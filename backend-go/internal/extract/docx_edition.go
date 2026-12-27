package extract

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// The coarse fingerprint is only a lookup key. Compare the entire edition,
// including the position and bytes of every referenced image. Unknown never matches.
type docxProbe struct {
	ctx     context.Context
	store   storage.Store
	digests map[string]string
}

func (p docxProbe) edition(fp, kind, stem, answer, analysis, figureKind string,
	image, svg, tikz, caption *string, diagram, options, structured, parts []byte, layout string) (string, bool) {
	if fp == "" {
		return "", false
	}
	var spec any
	if len(diagram) > 0 && json.Unmarshal(diagram, &spec) != nil {
		return "", false
	}
	var opts []string
	var choices, questions []map[string]any
	if json.Unmarshal(options, &opts) != nil || json.Unmarshal(structured, &choices) != nil || json.Unmarshal(parts, &questions) != nil {
		return "", false
	}
	top := map[string]any{"figureKind": figureKind, "stemLatex": stem}
	for key, val := range map[string]*string{"figureImageKey": image, "figureSvg": svg, "figureTikz": tikz, "figureCaption": caption} {
		if val != nil {
			top[key] = *val
		}
	}
	if !p.resolve(top) {
		return "", false
	}
	for _, group := range [][]map[string]any{choices, questions} {
		for _, item := range group {
			if !p.resolve(item) {
				return "", false
			}
		}
	}
	raw, err := json.Marshal([]any{fp, kind, top, answer, analysis, spec, opts, choices, questions, layout})
	return string(raw), err == nil
}

func (p docxProbe) resolve(slot map[string]any) bool {
	if slot == nil {
		return false
	}
	if value := slot["figureImageKey"]; value != nil {
		key, ok := value.(string)
		if !ok || strings.TrimSpace(key) == "" || p.store == nil {
			return false
		}
		digest, cached := p.digests[key]
		if !cached {
			data, err := p.store.Get(p.ctx, key, 8<<20)
			if err != nil {
				return false
			}
			if _, err := assets.DecodeImageBounded(data, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels); err != nil {
				return false
			}
			sum := sha256.Sum256(data)
			digest = hex.EncodeToString(sum[:])
			p.digests[key] = digest
		}
		slot["figureImageKey"] = digest
	} else {
		kind, _ := slot["figureKind"].(string)
		stem, _ := slot["stemLatex"].(string)
		svg, _ := slot["figureSvg"].(string)
		tikz, _ := slot["figureTikz"].(string)
		if (kind != "" && kind != "none" || strings.Contains(stem, "如图") || strings.Contains(stem, "下图")) && strings.TrimSpace(svg+tikz) == "" {
			return false
		}
	}
	if value := slot["structuredOptions"]; value != nil {
		options, ok := value.([]any)
		if !ok {
			return false
		}
		for _, raw := range options {
			option, ok := raw.(map[string]any)
			if !ok || !p.resolve(option) {
				return false
			}
		}
	}
	return true
}

func (d *DocxExtractResult) allImagesAssigned(questions []PreparedDocxQuestion) bool {
	refs := reImgTag.FindAllStringSubmatch(d.Text, -1)
	if d.imageReferences != len(refs) {
		return false
	}
	remaining := make(map[string]int)
	for _, ref := range refs {
		remaining[ref[1]]++
	}
	for _, q := range questions {
		if q.FigureImageID != "" {
			remaining[q.FigureImageID]--
		}
	}
	for _, count := range remaining {
		if count != 0 {
			return false
		}
	}
	return true
}
