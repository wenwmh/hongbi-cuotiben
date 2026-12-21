package assets

import (
	"bytes"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"path"
	"strconv"
	"strings"
)

const (
	MaxPDFSingleFileBytes   int64 = 50 * 1024 * 1024
	MaxImageSingleFileBytes int64 = 20 * 1024 * 1024
	MaxTotalUploadBytes     int64 = 64 * 1024 * 1024
	MaxUploadFiles                = 40
	MaxScanImageBytes             = 15_000_000
	ImageJSONBodyLimit      int64 = 24_000_000
	PDFHeaderScanBytes            = 1024
)

var (
	pdfMagic   = []byte("%PDF-")
	pngMagic   = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	heifBrands = map[string]struct{}{
		"heic": {}, "heix": {}, "hevc": {}, "hevx": {},
		"mif1": {}, "msf1": {}, "heis": {}, "hevs": {},
		"heim": {}, "hevm": {},
	}
	mimeDefaultExt = map[string]string{
		"application/pdf": "pdf",
		"image/jpeg":      "jpg",
		"image/png":       "png",
		"image/webp":      "webp",
		"image/heic":      "heic",
	}
)

func isHEIF(data []byte) bool {
	if len(data) < 12 || string(data[4:8]) != "ftyp" {
		return false
	}
	if _, ok := heifBrands[string(data[8:12])]; ok {
		return true
	}
	declaredBoxSize := binary.BigEndian.Uint32(data[0:4])
	boxEnd := min(len(data), 64)
	if declaredBoxSize >= 16 {
		boxEnd = min(len(data), int(declaredBoxSize), 256)
	}
	for offset := 16; offset+4 <= boxEnd; offset += 4 {
		if _, ok := heifBrands[string(data[offset:offset+4])]; ok {
			return true
		}
	}
	return false
}

// SniffAllowedUpload validates file magic bytes matching apps/api/src/assets.ts sniffAllowedUpload.
// For PDFs with leading preamble bytes within the first 1024 bytes, trimmed starts at "%PDF-".
func SniffAllowedUpload(head []byte) (mimeType string, trimmed []byte, ok bool) {
	if len(head) >= 8 && bytes.Equal(head[:8], pngMagic) {
		return "image/png", head, true
	}
	if len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff {
		return "image/jpeg", head, true
	}
	if len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP" {
		return "image/webp", head, true
	}
	if isHEIF(head) {
		return "image/heic", head, true
	}
	scanLen := min(len(head), PDFHeaderScanBytes)
	if idx := bytes.Index(head[:scanLen], pdfMagic); idx >= 0 {
		return "application/pdf", head[idx:], true
	}
	return "", nil, false
}

// DetectServingMime sniffs a safe response Content-Type from object bytes (never HTML or SVG).
func DetectServingMime(data []byte) string {
	if m, _, ok := SniffAllowedUpload(data); ok {
		return m
	}
	return "application/octet-stream"
}

// DefaultExtForMime returns the canonical file extension (without dot) for an allowed upload MIME.
func DefaultExtForMime(mimeType string) string {
	if ext, ok := mimeDefaultExt[mimeType]; ok {
		return ext
	}
	return "bin"
}

// IsExplicitNonGenericMime normalizes declared part MIME, ignoring empty or octet-stream placeholders.
func IsExplicitNonGenericMime(raw string) string {
	clean := strings.ToLower(strings.TrimSpace(strings.Split(raw, ";")[0]))
	if clean == "" || clean == "application/octet-stream" || clean == "binary/octet-stream" {
		return ""
	}
	return clean
}

// SanitizeFilename strips control chars and path separators, bounding length to <= 200 runes.
func SanitizeFilename(raw, mimeType string, seq int) string {
	var b strings.Builder
	for _, r := range raw {
		if r <= 0x1f || r == 0x7f || r == '/' || r == '\\' {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	fallbackExt := DefaultExtForMime(mimeType)
	if cleaned == "" {
		return fmt.Sprintf("file_%d.%s", seq, fallbackExt)
	}
	runes := []rune(cleaned)
	if len(runes) <= 200 {
		return cleaned
	}
	ext := path.Ext(cleaned)
	if len([]rune(ext)) < 2 || len([]rune(ext)) > 16 {
		ext = "." + fallbackExt
	}
	extRunes := []rune(ext)
	keep := max(1, 200-len(extRunes))
	return string(runes[:keep]) + ext
}

// ComputeETag computes a strong quoted SHA-1 ETag over key and byte length (matching option-figures.ts).
func ComputeETag(key string, size int) string {
	h := sha1.New()
	_, _ = h.Write([]byte(key))
	_, _ = h.Write([]byte(":"))
	_, _ = h.Write([]byte(strconv.Itoa(size)))
	return `"` + hex.EncodeToString(h.Sum(nil)) + `"`
}

// MatchesIfNoneMatch checks RFC 9110 weak/strong ETag comparison for conditional GET 304.
func MatchesIfNoneMatch(headerVal, etag string) bool {
	if strings.TrimSpace(headerVal) == "" {
		return false
	}
	stripWeak := func(tag string) string {
		t := strings.TrimSpace(tag)
		if len(t) >= 2 && (t[0] == 'W' || t[0] == 'w') && t[1] == '/' {
			return t[2:]
		}
		return t
	}
	target := stripWeak(etag)
	for _, part := range strings.Split(headerVal, ",") {
		trimmed := strings.TrimSpace(part)
		if trimmed == "*" || stripWeak(trimmed) == target {
			return true
		}
	}
	return false
}
