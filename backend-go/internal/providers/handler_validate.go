package providers

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

var validIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

type optionalString struct {
	Set   bool
	Value string
}

func (o *optionalString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Set = true
	o.Value = s
	return nil
}

type optionalNullableString struct {
	Set   bool
	Value *string
}

func (o *optionalNullableString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Value = &s
	return nil
}

type optionalBool struct {
	Set   bool
	Value bool
}

func (o *optionalBool) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err != nil {
		return err
	}
	o.Set = true
	o.Value = b
	return nil
}

type optionalFloat64 struct {
	Set   bool
	Value float64
}

func (o *optionalFloat64) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var f float64
	if err := json.Unmarshal(trimmed, &f); err != nil {
		return err
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return errors.New("non-finite float")
	}
	o.Set = true
	o.Value = f
	return nil
}

func utf16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

func validateTitle(s string) (string, bool) {
	if strings.ContainsRune(s, '\x00') {
		return "", false
	}
	trimmed := strings.TrimSpace(s)
	n, ok := utf16Len(trimmed)
	return trimmed, ok && n >= 1 && n <= 200
}

func validateAPIKey(s string, minUTF16, maxUTF16 int) bool {
	n, ok := utf16Len(s)
	return ok && n >= minUTF16 && n <= maxUTF16
}

func validateCost(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= maxScoreCost
}

func validateURLString(raw string, maxUTF16 int) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return "", false
	}
	if maxUTF16 > 0 {
		n, ok := utf16Len(trimmed)
		if !ok || n > maxUTF16 {
			return "", false
		}
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	return trimmed, true
}
