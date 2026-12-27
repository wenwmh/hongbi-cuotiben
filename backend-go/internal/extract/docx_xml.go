package extract

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
)

func parseDocxXMLSafe(xmlBytes []byte, files map[string]*zip.File, rels map[string]docxRelEntry, budget *docxInflateBudget) (*DocxExtractResult, error) {
	dec := xml.NewDecoder(bytes.NewReader(xmlBytes))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var lines []string
	var paraStack []*strings.Builder
	inText := false
	elements := 0
	xmlDepth := 0
	totalChars := 0

	var ommlStack []*ommlNode
	mathCount := 0

	images := make([]DocxExtractedImage, 0)
	pathToImgID := make(map[string]string)
	skippedPaths := make(map[string]struct{})
	skippedUnsupported := 0
	imageAttempts := 0
	imageReferences := 0
	totalImgBytes := int64(0)

	appendBudget := func(chunk string) error {
		if chunk == "" {
			return nil
		}
		totalChars += len(chunk)
		if totalChars > DocxMaxTextChars {
			return errors.New("docx text budget exceeded")
		}
		if len(paraStack) > 0 {
			paraStack[len(paraStack)-1].WriteString(chunk)
		} else {
			lines = append(lines, chunk)
		}
		return nil
	}

	resolveEmbeddedImage := func(rid string) error {
		if rid == "" || len(rels) == 0 {
			return nil
		}
		entry, ok := rels[rid]
		if !ok || !entry.isImageRel || !strings.HasPrefix(entry.target, "word/media/") {
			return nil
		}
		zipPath := entry.target
		if existingID, ok := pathToImgID[zipPath]; ok {
			return appendBudget("[IMG:" + existingID + "]")
		}
		if _, skipped := skippedPaths[zipPath]; skipped {
			return nil
		}
		if len(images) >= DocxMaxImages || imageAttempts >= DocxMaxImageAttempts {
			skippedPaths[zipPath] = struct{}{}
			skippedUnsupported++
			return nil
		}
		imageAttempts++
		imgObj, added, skipped, fatalErr := extractDocxImage(files[zipPath], zipPath, len(images)+1, totalImgBytes, budget)
		if fatalErr != nil {
			return fatalErr
		}
		if skipped || imgObj == nil {
			skippedPaths[zipPath] = struct{}{}
			skippedUnsupported++
			return nil
		}
		totalImgBytes += added
		images = append(images, *imgObj)
		pathToImgID[zipPath] = imgObj.ID
		return appendBudget("[IMG:" + imgObj.ID + "]")
	}

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("invalid docx xml: %w", err)
		}
		switch t := tok.(type) {
		case xml.Directive:
			return nil, errors.New("DTD or entity declarations are forbidden in docx XML")
		case xml.StartElement:
			elements++
			xmlDepth++
			if elements > DocxMaxElements {
				return nil, errors.New("docx XML element budget exceeded")
			}
			if xmlDepth > DocxMaxXMLDepth*2 {
				return nil, errors.New("docx XML nesting depth exceeded")
			}
			local := t.Name.Local
			ns := t.Name.Space
			if len(ommlStack) > 0 {
				if len(ommlStack) >= DocxMaxXMLDepth {
					return nil, errors.New("docx OMML nesting depth exceeded")
				}
				node := newOmmlNode(local, t.Attr)
				parent := ommlStack[len(ommlStack)-1]
				parent.children = append(parent.children, node)
				ommlStack = append(ommlStack, node)
				continue
			}
			if ns == ommlNamespace && (local == "oMathPara" || local == "oMath") {
				ommlStack = append(ommlStack, newOmmlNode(local, t.Attr))
				continue
			}
			if local == "p" {
				if len(paraStack) >= DocxMaxXMLDepth {
					return nil, errors.New("docx paragraph nesting depth exceeded")
				}
				paraStack = append(paraStack, &strings.Builder{})
			} else if len(paraStack) > 0 {
				switch local {
				case "t":
					inText = true
				case "tab":
					if err := appendBudget("\t"); err != nil {
						return nil, err
					}
				case "br":
					if err := appendBudget("\n"); err != nil {
						return nil, err
					}
				case "blip":
					imageReferences++
					for _, a := range t.Attr {
						if a.Name.Local == "embed" && strings.TrimSpace(a.Value) != "" {
							if err := resolveEmbeddedImage(strings.TrimSpace(a.Value)); err != nil {
								return nil, err
							}
							break
						}
					}
				case "imagedata":
					imageReferences++
					for _, a := range t.Attr {
						if a.Name.Local == "id" && strings.TrimSpace(a.Value) != "" {
							if err := resolveEmbeddedImage(strings.TrimSpace(a.Value)); err != nil {
								return nil, err
							}
							break
						}
					}
				}
			}
		case xml.CharData:
			if len(ommlStack) > 0 {
				totalChars += len(t)
				if totalChars > DocxMaxTextChars {
					return nil, errors.New("docx text budget exceeded")
				}
				ommlStack[len(ommlStack)-1].text.Write(t)
				continue
			}
			if inText && len(paraStack) > 0 {
				if err := appendBudget(string(t)); err != nil {
					return nil, err
				}
			}
		case xml.EndElement:
			if xmlDepth > 0 {
				xmlDepth--
			}
			local := t.Name.Local
			if len(ommlStack) > 0 {
				finished := ommlStack[len(ommlStack)-1]
				ommlStack = ommlStack[:len(ommlStack)-1]
				if len(ommlStack) == 0 {
					if finished.tag == "oMathPara" {
						var rendered []string
						for _, ch := range finished.children {
							if ch.tag == "oMath" {
								lp, oerr := ommlRenderRoot(ch)
								if oerr != nil {
									return nil, oerr
								}
								if lp != "" {
									rendered = append(rendered, lp)
								}
							}
						}
						if len(rendered) == 0 {
							lp, oerr := ommlRenderRoot(finished)
							if oerr != nil {
								return nil, oerr
							}
							if lp != "" {
								rendered = append(rendered, lp)
							}
						}
						if len(rendered) > 0 {
							mathCount += len(rendered)
							if err := appendBudget("$$" + strings.Join(rendered, ` \\ `) + "$$"); err != nil {
								return nil, err
							}
						}
					} else if finished.tag == "oMath" {
						lp, oerr := ommlRenderRoot(finished)
						if oerr != nil {
							return nil, oerr
						}
						if lp != "" {
							mathCount++
							if err := appendBudget("$" + lp + "$"); err != nil {
								return nil, err
							}
						}
					}
				}
				continue
			}
			if local == "t" {
				inText = false
			} else if local == "p" && len(paraStack) > 0 {
				sb := paraStack[len(paraStack)-1]
				paraStack = paraStack[:len(paraStack)-1]
				if line := strings.TrimSpace(sb.String()); line != "" {
					lines = append(lines, line)
				}
			}
		}
	}

	return &DocxExtractResult{
		imageReferences: imageReferences,
		Text:            strings.Join(lines, "\n"),
		Paragraphs:      len(lines),
		Images:          images,
		Stats: DocxStats{
			MathCount:                mathCount,
			ImageCount:               len(images),
			SkippedUnsupportedImages: skippedUnsupported,
		},
	}, nil
}

func newOmmlNode(tag string, attrs []xml.Attr) *ommlNode {
	m := make(map[string]string, len(attrs))
	for _, a := range attrs {
		m[a.Name.Local] = a.Value
	}
	return &ommlNode{tag: tag, attrs: m}
}
