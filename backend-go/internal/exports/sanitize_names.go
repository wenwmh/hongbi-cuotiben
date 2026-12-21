package exports

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

var (
	reSafeZipFigPath = regexp.MustCompile(`^figures/[A-Za-z0-9_.-]+$`)
	reASCIIFigStrip  = regexp.MustCompile(`[^A-Za-z0-9_-]+`)
	reZipSegBad      = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]+`)
	reMultiDots      = regexp.MustCompile(`\.\.+`)
	reHeaderBadChars = regexp.MustCompile(`[\r\n\x00/\\:*?"<>|]`)
	reNonASCIIPrint  = regexp.MustCompile(`[^\x20-\x7e]`)
)

// ContentDispositionAttachment builds an RFC 5987 Content-Disposition attachment header
// strictly stripping all Unicode control characters and percent-encoding all non-attr-char
// bytes (including ';', ',', '=', '!', '\”, '(', ')', '*') so browsers never truncate filenames.
func ContentDispositionAttachment(filename, asciiFallback string) string {
	safeFallback := strings.TrimSpace(reNonASCIIPrint.ReplaceAllString(
		strings.NewReplacer("\r", "_", "\n", "_", `"`, "_", `\`, "_", ";", "_").Replace(replaceControlRunes(asciiFallback, ' ')),
		"_",
	))
	if safeFallback == "" {
		safeFallback = "download"
	}
	cleaned := replaceControlRunes(filename, ' ')
	cleaned = reHeaderBadChars.ReplaceAllString(cleaned, "_")
	cleaned = reMultiSpace.ReplaceAllString(cleaned, " ")
	cleaned = strings.TrimSpace(cleaned)
	cleaned = truncateRunes(cleaned, 120)
	finalName := cleaned
	if finalName == "" {
		finalName = safeFallback
	}
	encoded := encodeRFC5987(finalName)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, safeFallback, encoded)
}

func replaceControlRunes(s string, repl rune) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return repl
		}
		return r
	}, s)
}

// encodeRFC5987 percent-encodes every byte outside a strict safe subset of RFC 5987 attr-char.
// Notably ';', ',', '=', '!', '\”, '(', ')', '*', space, and all non-ASCII UTF-8 bytes are encoded.
func encodeRFC5987(s string) string {
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isRFC5987SafeAttrChar(c) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		}
	}
	return b.String()
}

func isRFC5987SafeAttrChar(c byte) bool {
	if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
		return true
	}
	switch c {
	case '#', '$', '&', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	default:
		return false
	}
}

// SanitizeASCIIFigureSegment produces a safe ASCII filename segment for ZIP figure entries.
func SanitizeASCIIFigureSegment(raw, fallback string) string {
	s := norm.NFKC.String(raw)
	s = reMultiDots.ReplaceAllString(s, "_")
	s = reASCIIFigStrip.ReplaceAllString(s, "_")
	s = strings.Trim(s, "_")
	if len(s) > 28 {
		s = s[:28]
	}
	if s == "" {
		return fallback
	}
	return s
}

// SanitizeZipEntrySegment produces a safe UTF-8 filename segment for student ZIP entries.
func SanitizeZipEntrySegment(raw, fallback string) string {
	s := replaceControlRunes(raw, ' ')
	s = reMultiDots.ReplaceAllString(s, "_")
	s = reZipSegBad.ReplaceAllString(s, "_")
	s = reMultiSpace.ReplaceAllString(s, " ")
	s = strings.Trim(s, "._ ")
	if s == "" {
		return fallback
	}
	return truncateRunes(s, 60)
}

// ValidateZipFigurePath ensures a planned figure path stays strictly under figures/.
func ValidateZipFigurePath(relPath string) error {
	if !strings.HasPrefix(relPath, "figures/") ||
		strings.Contains(relPath, "..") ||
		strings.ContainsRune(relPath, '\\') ||
		strings.ContainsRune(relPath, '\x00') ||
		!reSafeZipFigPath.MatchString(relPath) {
		return fmt.Errorf("unsafe figure path rejected: %q", relPath)
	}
	return nil
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	count := 0
	for idx := range s {
		if count == max {
			return s[:idx]
		}
		count++
	}
	return s
}
