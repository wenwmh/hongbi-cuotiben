package aiengine

import (
	"encoding/xml"
	"fmt"
	"io"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Only code rendered by the sandbox can receive a Gate 1 receipt. Import a
// static drawing into that language. Never embed a teacher's XML in output.
func importSVG(input string) (string, error) {
	if len(input) > 65536 {
		return "", ErrInvalid
	}
	d := xml.NewDecoder(strings.NewReader(input))
	var code strings.Builder
	var height int
	var root, closed bool
	for {
		tok, err := d.Token()
		if err == io.EOF && closed && code.Len() <= 32768 {
			return code.String(), nil
		}
		if err != nil {
			return "", ErrInvalid
		}
		switch n := tok.(type) {
		case xml.StartElement:
			if closed || n.Name.Space != "" && n.Name.Space != "http://www.w3.org/2000/svg" {
				return "", ErrInvalid
			}
			attrs := map[string]string{}
			for _, a := range n.Attr {
				k := a.Name.Local
				if a.Name.Space != "" || attrs[k] != "" || a.Value == "" {
					return "", ErrInvalid
				}
				attrs[k] = a.Value
			}
			if !root {
				if n.Name.Local != "svg" {
					return "", ErrInvalid
				}
				w, h, ok := viewport(attrs)
				if !ok {
					return "", ErrInvalid
				}
				root, height = true, h
				fmt.Fprintf(&code, "c=Canvas(width=%d,height=%d,xmin=0,xmax=%d,ymin=0,ymax=%d,padding=0)\n", w, h, w, h)
				continue
			}
			var content strings.Builder
			for {
				part, err := d.Token()
				if err != nil {
					return "", ErrInvalid
				}
				if _, ok := part.(xml.EndElement); ok {
					break
				}
				text, ok := part.(xml.CharData)
				if !ok {
					return "", ErrInvalid
				}
				content.Write(text)
			}
			cmd, err := primitive(n.Name.Local, attrs, strings.TrimSpace(content.String()), float64(height))
			if err != nil {
				return "", err
			}
			code.WriteString(cmd + "\n")
		case xml.EndElement:
			closed = true
		case xml.CharData:
			if strings.TrimSpace(string(n)) != "" {
				return "", ErrInvalid
			}
		default:
			return "", ErrInvalid
		}
	}
}

func viewport(a map[string]string) (int, int, bool) {
	if ns := a["xmlns"]; ns != "" && ns != "http://www.w3.org/2000/svg" {
		return 0, 0, false
	}
	v := strings.Fields(a["viewBox"])
	if len(v) != 4 || v[0] != "0" || v[1] != "0" {
		return 0, 0, false
	}
	for k, s := range a {
		if !slices.Contains([]string{"width", "height", "viewBox", "xmlns"}, k) || k == "width" && s != v[2] || k == "height" && s != v[3] {
			return 0, 0, false
		}
	}
	w, _ := strconv.Atoi(v[2])
	h, _ := strconv.Atoi(v[3])
	return w, h, w >= 40 && w <= 1600 && h >= 40 && h <= 1600
}

var paint = regexp.MustCompile(`^(#[a-fA-F0-9]{6}|black|white|none)$`)

func primitive(name string, a map[string]string, text string, h float64) (string, error) {
	var invalid bool
	get := func(k, fallback string) string {
		s, ok := a[k]
		delete(a, k)
		if !ok {
			return fallback
		}
		return s
	}
	number := func(k, fallback string) float64 {
		n, err := strconv.ParseFloat(get(k, fallback), 64)
		if err != nil || math.IsNaN(n) || math.Abs(n) > 3200 {
			invalid = true
		}
		return n
	}
	color := func(k, fallback string) string {
		s := get(k, fallback)
		if !paint.MatchString(s) {
			invalid = true
		}
		return s
	}
	var cmd string
	if name == "text" {
		anchor := get("text-anchor", "start")
		if text == "" || len(text) > 128 || !slices.Contains([]string{"start", "middle", "end"}, anchor) {
			return "", ErrInvalid
		}
		cmd = fmt.Sprintf("c.text(%g,%g,%q,size=%g,anchor=%q,color=%q)", number("x", ""), h-number("y", ""), text, number("font-size", "14"), anchor, color("fill", "black"))
	} else {
		if text != "" {
			return "", ErrInvalid
		}
		stroke, width := color("stroke", "none"), number("stroke-width", "1")
		switch name {
		case "line":
			if stroke == "none" {
				return "", ErrInvalid
			}
			cmd = fmt.Sprintf("c.segment((%g,%g),(%g,%g),color=%q,width=%g)", number("x1", ""), h-number("y1", ""), number("x2", ""), h-number("y2", ""), stroke, width)
		case "circle":
			cmd = fmt.Sprintf("c.circle((%g,%g),%g,color=%q,width=%g,fill=%q,fill_opacity=1)", number("cx", ""), h-number("cy", ""), number("r", ""), stroke, width, color("fill", "black"))
		default:
			return "", ErrInvalid
		}
	}
	if invalid || len(a) != 0 {
		return "", ErrInvalid
	}
	return cmd, nil
}
