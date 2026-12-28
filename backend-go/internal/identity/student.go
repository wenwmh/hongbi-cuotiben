package identity

import (
	"crypto/rand"
	"fmt"
	"math/big"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

const TemporaryTTL = 7 * 24 * time.Hour

// Keep the accepted alphabet in sync with schema loginName and users_username_check.
var loginName = regexp.MustCompile(`^([a-z0-9_.-]{3,64}|[0-9]{1,64}|[a-z][0-9]|[0-9][a-z]|[㐀-䶿一-鿿𠀀-𪛟0-9]{2,64})$`)
var legacy = regexp.MustCompile(`^[a-z0-9_.-]{3,64}$`)
var hasLetter = regexp.MustCompile(`[a-z]`)

// Only explicit legacy usernames can use the old account-linking API.
func CanLinkByLogin(login, displayName string) bool {
	return legacy.MatchString(login) && hasLetter.MatchString(login) && displayName == ""
}

var control = regexp.MustCompile(`[[:cntrl:]]`)

func NormalizeUsername(raw string) (string, bool) {
	u := strings.ToLower(strings.TrimSpace(raw))
	return u, loginName.MatchString(u)
}

func ValidDisplayName(name string) bool {
	return name != "" && len(utf16.Encode([]rune(name))) <= 64 && !control.MatchString(name)
}

func ValidTemporary(password string) bool {
	n := len(utf16.Encode([]rune(password)))
	return n >= 8 && n <= 256 && !control.MatchString(password) && strings.TrimSpace(password) != ""
}

func GenerateTemporary() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(100000000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%08d", n.Int64()), nil
}
