package netguard_test

import (
	"context"
	"errors"
	"net/netip"
	"net/url"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

func TestCheckIP_AdminBlocksIPv6TransitionAndEmbeddedMetadata(t *testing.T) {
	// Even when AllowPrivate=true (admin), all IPv6 translation/tunnel prefixes
	// and embedded metadata/CGNAT addresses MUST be strictly blocked.
	blockedForAdmin := []struct {
		name string
		ip   string
	}{
		{"ipv4_compat_metadata", "::169.254.169.254"},
		{"ipv4_compat_cgnat", "::100.64.0.1"},
		{"ipv4_compat_loopback", "::127.0.0.1"},
		{"siit_metadata", "::ffff:0:169.254.169.254"},
		{"siit_loopback", "::ffff:0:127.0.0.1"},
		{"nat64_wk_metadata", "64:ff9b::169.254.169.254"},
		{"nat64_wk_cgnat", "64:ff9b::100.64.0.1"},
		{"nat64_local_metadata", "64:ff9b:1::169.254.169.254"},
		{"6to4_metadata", "2002:a9fe:a9fe::1"},
		{"6to4_cgnat", "2002:6440:0001::1"},
		// Teredo embeds client IPv4 inverted in last 32 bits: ^169.254.169.254 = 0x56015601
		{"teredo_metadata", "2001:0000:4136:e378:8000:63bf:5601:5601"},
		{"deprecated_site_local", "fec0::1"},
	}
	for _, tc := range blockedForAdmin {
		t.Run(tc.name, func(t *testing.T) {
			err := netguard.CheckIP(netip.MustParseAddr(tc.ip), true, false)
			if !errors.Is(err, netguard.ErrRestrictedAddress) {
				t.Fatalf("CheckIP(%s, allowPrivate=true): got %v, want ErrRestrictedAddress", tc.ip, err)
			}
		})
	}
	// ::1 loopback MUST remain allowed for admin / loopback test mode
	if err := netguard.CheckIP(netip.MustParseAddr("::1"), true, false); err != nil {
		t.Fatalf("expected ::1 allowed for admin, got %v", err)
	}
}

func TestCheckIP_NonAdminBlocksAdditionalReservedRanges(t *testing.T) {
	extraBlocked := []string{
		"2001:2::1",       // Benchmarking IPv6
		"2001:3::1",       // AMT IPv6
		"2001:10::1",      // ORCHID
		"2001:20::1",      // ORCHIDv2
		"2620:4f:8000::1", // Direct Delegation AS112-v6
		"3fff::1",         // RFC 9637 Documentation IPv6
		"192.88.99.1",     // 6to4 Relay Anycast
		"192.31.196.1",    // AS112-v4
		"192.175.48.1",    // Direct Delegation AS112-v4
		"192.52.193.1",    // AMT IPv4
	}
	for _, ip := range extraBlocked {
		err := netguard.CheckIP(netip.MustParseAddr(ip), false, false)
		if !errors.Is(err, netguard.ErrPrivateAddress) {
			t.Fatalf("CheckIP(%s, allowPrivate=false): got %v, want ErrPrivateAddress", ip, err)
		}
	}
}

func TestCheckProviderURL_WHATWGStrictnessAndBlockedInfrastructure(t *testing.T) {
	pubLookup := func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}

	malformed := []struct {
		name string
		raw  string
	}{
		{"port_zero", "https://api.openai.com:0/v1"},
		{"port_overflow", "https://api.openai.com:99999/v1"},
		{"trailing_colon", "https://api.openai.com:/v1"},
		{"ipv6_bracket_prefix_truncation", "https://evil.com[2606:4700:4700::1111]/v1"},
		{"backslash_in_authority", `https://api.openai.com\@evil.com/v1`},
		{"space_in_authority", "https://api.openai.com /v1"},
		{"exceeds_2048_utf16", "https://api.openai.com/" + strings.Repeat("a", 2050)},
		{"control_char", "https://api.openai.com/v1\r\nX-Injected: 1"},
	}
	for _, tc := range malformed {
		t.Run(tc.name, func(t *testing.T) {
			_, err := netguard.CheckProviderURL(context.Background(), tc.raw, netguard.Options{
				AllowPrivate: true,
				LookupIP:     pubLookup,
			})
			if !errors.Is(err, netguard.ErrInvalidURL) {
				t.Fatalf("CheckProviderURL(%q): got %v, want ErrInvalidURL", tc.raw, err)
			}
		})
	}

	// BlockedPorts & BlockedOrigins apply even when AllowPrivate=true
	infraOpts := netguard.Options{
		AllowPrivate:   true,
		BlockedPorts:   []uint16{5432, 6379, 8010, 8082, 8083},
		BlockedOrigins: []string{"http://127.0.0.1:18010"},
		LookupIP:       pubLookup,
	}
	for _, raw := range []string{
		"http://127.0.0.1:5432/",
		"http://127.0.0.1:6379/",
		"http://127.0.0.1:8010/math/script",
		"http://127.0.0.1:8082/api/health",
		"http://127.0.0.1:8083/api/health",
		"http://127.0.0.1:18010/pdf/render",
	} {
		if _, err := netguard.CheckProviderURL(context.Background(), raw, infraOpts); !errors.Is(err, netguard.ErrRestrictedAddress) {
			t.Fatalf("expected infra target %s to be blocked, got %v", raw, err)
		}
	}
}

func TestCanonicalOrigin_NormalizesPortAndIPv6(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"https://API.OpenAI.com:00443/v1", "https://api.openai.com"},
		{"http://example.com:00080/v1", "http://example.com"},
		{"https://example.com:08443/v1", "https://example.com:8443"},
		{"https://[2001:4860:4860:0:0:0:0:8888]:00443/v1", "https://[2001:4860:4860::8888]"},
	}
	for _, tc := range cases {
		u, err := url.Parse(tc.raw)
		if err != nil {
			t.Fatalf("url.Parse(%s): %v", tc.raw, err)
		}
		if got := netguard.CanonicalOrigin(u); got != tc.want {
			t.Fatalf("CanonicalOrigin(%s) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestNewClient_RoundTripEnforcesSchemeAndUserInfo(t *testing.T) {
	client := netguard.NewClient(netguard.Options{AllowPrivate: false})

	if resp, err := client.Get("http://93.184.216.34/v1/models"); !errors.Is(err, netguard.ErrUnsafeScheme) {
		if resp != nil {
			resp.Body.Close()
		}
		t.Fatalf("expected ErrUnsafeScheme for plaintext http in NewClient(AllowPrivate=false), got %v", err)
	}
	if resp, err := client.Get("https://user:pass@93.184.216.34/v1/models"); !errors.Is(err, netguard.ErrUnsafeScheme) {
		if resp != nil {
			resp.Body.Close()
		}
		t.Fatalf("expected ErrUnsafeScheme for userinfo in NewClient, got %v", err)
	}
}

func TestSanitizeDiagnosticText_ClosesAllFourBypasses(t *testing.T) {
	// 1. Go JSON \u0026key=, HTML &amp;key=, URL-encoded %3Fkey%3D, \u003d
	raw1 := `{"url":"https://generativelanguage.googleapis.com/v1beta/models/g:generateContent?alt=sse\u0026key=UPSTREAM_SUBKEY_1"} &amp;key=UPSTREAM_SUBKEY_2 %3Fkey%3DUPSTREAM_SUBKEY_3 ?key\u003dUPSTREAM_SUBKEY_4`
	clean1 := netguard.SanitizeDiagnosticText(raw1, "")
	for _, leak := range []string{"UPSTREAM_SUBKEY_1", "UPSTREAM_SUBKEY_2", "UPSTREAM_SUBKEY_3", "UPSTREAM_SUBKEY_4"} {
		if strings.Contains(clean1, leak) {
			t.Fatalf("query secret bypass leaked %q in %q", leak, clean1)
		}
	}

	// 2. Composite Bearer token containing :, |, @
	raw2 := `Authorization: Bearer tenant123:secretPart999 and Bearer uid|pipeSecret@org`
	clean2 := netguard.SanitizeDiagnosticText(raw2, "")
	for _, leak := range []string{"secretPart999", "pipeSecret", "tenant123"} {
		if strings.Contains(clean2, leak) {
			t.Fatalf("bearer composite bypass leaked %q in %q", leak, clean2)
		}
	}

	// 3. Python single-quoted dict and JSON "key" field
	raw3 := `{'x-goog-api-key': 'py_dict_secret_99'} {"key": "json_key_secret_88"}`
	clean3 := netguard.SanitizeDiagnosticText(raw3, "")
	for _, leak := range []string{"py_dict_secret_99", "json_key_secret_88"} {
		if strings.Contains(clean3, leak) {
			t.Fatalf("dict/key bypass leaked %q in %q", leak, clean3)
		}
	}

	// 4. Multi-byte UTF-8 secret key rune-safe half slicing
	utf8Key := "密钥测试前缀_密钥测试后缀"
	raw4 := "upstream echoed prefix 密钥测试前缀 and suffix 密钥测试后缀"
	clean4 := netguard.SanitizeDiagnosticText(raw4, utf8Key)
	if strings.Contains(clean4, "密钥测试前缀") || strings.Contains(clean4, "密钥测试后缀") {
		t.Fatalf("utf8 half-key slice failed: %q", clean4)
	}
}
