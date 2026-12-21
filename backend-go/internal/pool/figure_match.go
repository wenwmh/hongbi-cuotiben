package pool

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func collectQuestionFigureKeys(figKey *string, opts []StructuredOption, parts []QuestionPart) []string {
	var keys []string
	if figKey != nil && strings.TrimSpace(*figKey) != "" {
		keys = append(keys, *figKey)
	}
	for _, o := range opts {
		if o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) != "" {
			keys = append(keys, *o.FigureImageKey)
		}
	}
	for _, p := range parts {
		if p.FigureImageKey != nil && strings.TrimSpace(*p.FigureImageKey) != "" {
			keys = append(keys, *p.FigureImageKey)
		}
		for _, o := range p.StructuredOptions {
			if o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) != "" {
				keys = append(keys, *o.FigureImageKey)
			}
		}
	}
	return sortedUnique(keys)
}

func isQuestionFigureMatching(
	ctx context.Context,
	store storage.Store,
	candFigKey, candFigSVG, candFigTikz *string,
	candOpts []StructuredOption,
	candParts []QuestionPart,
	incFigKey, incFigSVG, incFigTikz *string,
	incFigBytesSHA string,
	incOpts []StructuredOption,
	incParts []QuestionPart,
) bool {
	hashCache := make(map[string]string)
	getHash := func(key *string, explicit string) string {
		if explicit != "" {
			return explicit
		}
		if key == nil || strings.TrimSpace(*key) == "" || store == nil {
			return ""
		}
		k := strings.TrimSpace(*key)
		if h, ok := hashCache[k]; ok {
			return h
		}
		buf, err := store.Get(ctx, k, poolFigureMaxBytes)
		if err != nil {
			hashCache[k] = ""
			return ""
		}
		h := sha256HexBytes(buf)
		hashCache[k] = h
		return h
	}
	rasterMatch := func(cKey, iKey *string, explicit string) bool {
		ck := strings.TrimSpace(derefStr(cKey))
		ik := strings.TrimSpace(derefStr(iKey))
		cHas := ck != ""
		iHas := ik != "" || explicit != ""
		if cHas != iHas {
			return false
		}
		if !cHas {
			return true
		}
		if ck != "" && ik != "" && ck == ik {
			return true
		}
		ch := getHash(cKey, "")
		ih := getHash(iKey, explicit)
		return ch != "" && ih != "" && ch == ih
	}

	candHasTop := strings.TrimSpace(derefStr(candFigKey)) != "" ||
		strings.TrimSpace(derefStr(candFigSVG)) != "" ||
		strings.TrimSpace(derefStr(candFigTikz)) != ""
	incHasTop := strings.TrimSpace(derefStr(incFigKey)) != "" || incFigBytesSHA != "" ||
		strings.TrimSpace(derefStr(incFigSVG)) != "" ||
		strings.TrimSpace(derefStr(incFigTikz)) != ""
	if candHasTop != incHasTop {
		return false
	}
	if candHasTop {
		if strings.TrimSpace(derefStr(candFigSVG)) != strings.TrimSpace(derefStr(incFigSVG)) {
			return false
		}
		if strings.TrimSpace(derefStr(candFigTikz)) != strings.TrimSpace(derefStr(incFigTikz)) {
			return false
		}
		if !rasterMatch(candFigKey, incFigKey, incFigBytesSHA) {
			return false
		}
	}

	optsMatch := func(cOpts, iOpts []StructuredOption) bool {
		hasFig := func(list []StructuredOption) bool {
			for _, o := range list {
				if strings.TrimSpace(derefStr(o.FigureSvg)) != "" || strings.TrimSpace(derefStr(o.FigureImageKey)) != "" {
					return true
				}
			}
			return false
		}
		cAny, iAny := hasFig(cOpts), hasFig(iOpts)
		if !cAny && !iAny {
			return true
		}
		if cAny != iAny || len(cOpts) != len(iOpts) {
			return false
		}
		cByKey := make(map[string]StructuredOption, len(cOpts))
		for _, o := range cOpts {
			cByKey[strings.ToUpper(strings.TrimSpace(o.Key))] = o
		}
		for _, io := range iOpts {
			co, ok := cByKey[strings.ToUpper(strings.TrimSpace(io.Key))]
			if !ok {
				return false
			}
			if strings.TrimSpace(derefStr(co.FigureSvg)) != strings.TrimSpace(derefStr(io.FigureSvg)) {
				return false
			}
			if !rasterMatch(co.FigureImageKey, io.FigureImageKey, "") {
				return false
			}
		}
		return true
	}

	if !optsMatch(candOpts, incOpts) {
		return false
	}
	partsHaveFig := func(ps []QuestionPart) bool {
		for _, p := range ps {
			if strings.TrimSpace(derefStr(p.FigureSvg)) != "" || strings.TrimSpace(derefStr(p.FigureImageKey)) != "" {
				return true
			}
			for _, o := range p.StructuredOptions {
				if strings.TrimSpace(derefStr(o.FigureSvg)) != "" || strings.TrimSpace(derefStr(o.FigureImageKey)) != "" {
					return true
				}
			}
		}
		return false
	}
	if partsHaveFig(candParts) || partsHaveFig(incParts) {
		if len(candParts) != len(incParts) {
			return false
		}
		for i := range candParts {
			if strings.TrimSpace(derefStr(candParts[i].FigureSvg)) != strings.TrimSpace(derefStr(incParts[i].FigureSvg)) {
				return false
			}
			if !rasterMatch(candParts[i].FigureImageKey, incParts[i].FigureImageKey, "") {
				return false
			}
			if !optsMatch(candParts[i].StructuredOptions, incParts[i].StructuredOptions) {
				return false
			}
		}
	}
	return true
}

func (s *Service) cleanupRetiredFigureKeys(keys []string) {
	unique := sortedUnique(keys)
	if len(unique) == 0 || s.store == nil {
		return
	}
	bgCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, key := range unique {
		optNeedle, _ := json.Marshal([]map[string]string{{"figureImageKey": key}})
		partOptNeedle, _ := json.Marshal([]map[string]any{
			{"structuredOptions": []map[string]string{{"figureImageKey": key}}},
		})
		ref, err := s.q.IsFigureKeyReferenced(bgCtx, sqlcgen.IsFigureKeyReferencedParams{
			FigureKey:     key,
			OptNeedle:     optNeedle,
			PartOptNeedle: partOptNeedle,
		})
		if err != nil || (ref != nil && *ref) {
			continue
		}
		_ = s.store.Delete(bgCtx, key)
	}
}
