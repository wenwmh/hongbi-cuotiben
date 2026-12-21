package netguard_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

func TestCheckIP_BlocksAllSSRFVectorsByDefault(t *testing.T) {
	blocked := []struct {
		name string
		ip   string
		want error
	}{
		{"ipv4_loopback", "127.0.0.1", netguard.ErrPrivateAddress},
		{"ipv4_loopback_alt", "127.255.255.254", netguard.ErrPrivateAddress},
		{"ipv6_loopback", "::1", netguard.ErrPrivateAddress},
		{"ipv4_mapped_loopback", "::ffff:127.0.0.1", netguard.ErrPrivateAddress},
		{"ipv4_unspecified", "0.0.0.0", netguard.ErrRestrictedAddress},
		{"ipv6_unspecified", "::", netguard.ErrRestrictedAddress},
		{"cloud_metadata", "169.254.169.254", netguard.ErrRestrictedAddress},
		{"ipv4_mapped_metadata", "::ffff:169.254.169.254", netguard.ErrRestrictedAddress},
		{"ipv6_link_local", "fe80::1", netguard.ErrRestrictedAddress},
		{"rfc1918_10", "10.0.0.1", netguard.ErrPrivateAddress},
		{"rfc1918_172", "172.16.0.1", netguard.ErrPrivateAddress},
		{"rfc1918_192", "192.168.1.10", netguard.ErrPrivateAddress},
		{"ipv6_ula", "fc00::1", netguard.ErrPrivateAddress},
		{"ipv6_ula_fd", "fd12:3456:789a::1", netguard.ErrPrivateAddress},
		{"cgnat", "100.64.0.1", netguard.ErrRestrictedAddress},
		{"clash_fake_ip", "198.18.0.1", netguard.ErrFakeIPAddress},
		{"clash_fake_ip_upper", "198.19.255.254", netguard.ErrFakeIPAddress},
		{"multicast_v4", "224.0.0.1", netguard.ErrRestrictedAddress},
		{"multicast_v6", "ff02::1", netguard.ErrRestrictedAddress},
		{"broadcast", "255.255.255.255", netguard.ErrRestrictedAddress},
		{"doc_v4_test1", "192.0.2.1", netguard.ErrPrivateAddress},
		{"doc_v4_test2", "198.51.100.1", netguard.ErrPrivateAddress},
		{"doc_v4_test3", "203.0.113.1", netguard.ErrPrivateAddress},
		{"reserved_class_e", "240.0.0.1", netguard.ErrPrivateAddress},
		{"doc_v6", "2001:db8::1", netguard.ErrPrivateAddress},
		{"teredo_v6", "2001:0000:4136:e378::1", netguard.ErrRestrictedAddress},
		{"nat64_v6", "64:ff9b::127.0.0.1", netguard.ErrRestrictedAddress},
	}

	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			addr := netip.MustParseAddr(tc.ip)
			err := netguard.CheckIP(addr, false, false)
			if err == nil {
				t.Fatalf("expected %s to be blocked, got nil", tc.ip)
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("CheckIP(%s): got %v, want %v", tc.ip, err, tc.want)
			}
		})
	}

	allowed := []string{
		"93.184.216.34",
		"1.1.1.1",
		"8.8.8.8",
		"2606:2800:220:1:248:1893:25c8:1946",
	}
	for _, ip := range allowed {
		if err := netguard.CheckIP(netip.MustParseAddr(ip), false, false); err != nil {
			t.Fatalf("expected public IP %s to be allowed, got %v", ip, err)
		}
	}
}

func TestCheckIP_AdminStillBlocksMetadataCGNATMulticast(t *testing.T) {
	// Admin allows local/private/Fake-IP
	for _, okIP := range []string{"127.0.0.1", "::1", "10.0.0.1", "192.168.1.5", "198.18.0.1"} {
		if err := netguard.CheckIP(netip.MustParseAddr(okIP), true, false); err != nil {
			t.Fatalf("expected admin to allow %s, got %v", okIP, err)
		}
	}
	// Admin MUST still block cloud metadata, link-local, CGNAT, unspecified, multicast, broadcast
	for _, badIP := range []string{
		"169.254.169.254",
		"::ffff:169.254.169.254",
		"fe80::1",
		"100.64.0.1",
		"0.0.0.0",
		"::",
		"224.0.0.1",
		"ff02::1",
		"255.255.255.255",
	} {
		if err := netguard.CheckIP(netip.MustParseAddr(badIP), true, false); err == nil {
			t.Fatalf("expected admin to block %s, got nil", badIP)
		}
	}
}

func TestCheckProviderURL_DualDNSWithPrivateIPRejected(t *testing.T) {
	opts := netguard.Options{
		AllowPrivate: false,
		LookupIP: func(_ context.Context, _ string) ([]netip.Addr, error) {
			return []netip.Addr{
				netip.MustParseAddr("93.184.216.34"),
				netip.MustParseAddr("10.0.0.1"),
			}, nil
		},
	}
	if _, err := netguard.CheckProviderURL(context.Background(), "https://dual.example.com/v1", opts); !errors.Is(err, netguard.ErrPrivateAddress) {
		t.Fatalf("expected dual DNS record containing private IP to be rejected, got %v", err)
	}
}

func TestCheckProviderURL_SchemesAndFormatting(t *testing.T) {
	pubLookup := func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	cases := []struct {
		name         string
		raw          string
		allowPrivate bool
		wantErr      error
	}{
		{"teacher_http_rejected", "http://api.example.com/v1", false, netguard.ErrUnsafeScheme},
		{"teacher_ftp_rejected", "ftp://api.example.com/v1", false, netguard.ErrUnsafeScheme},
		{"teacher_userinfo_rejected", "https://u:p@api.example.com/v1", false, netguard.ErrUnsafeScheme},
		{"teacher_query_rejected", "https://api.example.com/v1?key=1", false, netguard.ErrUnsafeScheme},
		{"teacher_fragment_rejected", "https://api.example.com/v1#frag", false, netguard.ErrUnsafeScheme},
		{"teacher_localhost_rejected", "https://localhost/v1", false, netguard.ErrPrivateAddress},
		{"teacher_dot_local_rejected", "https://ollama.local/v1", false, netguard.ErrPrivateAddress},
		{"teacher_single_label_rejected", "https://py-tools/v1", false, netguard.ErrPrivateAddress},
		{"teacher_https_public_ok", "https://api.example.com/v1", false, nil},
		{"admin_http_local_ok", "http://127.0.0.1:11434/v1", true, nil},
		{"admin_query_rejected", "http://127.0.0.1:11434/v1?a=1", true, netguard.ErrUnsafeScheme},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := netguard.CheckProviderURL(context.Background(), tc.raw, netguard.Options{
				AllowPrivate: tc.allowPrivate,
				LookupIP:     pubLookup,
			})
			if tc.wantErr == nil && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("got %v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestClient_BlocksRedirectsToInternalIPs(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer srv.Close()

	client := netguard.NewClient(netguard.Options{
		AllowLoopbackForTest: true,
		Timeout:              5 * time.Second,
	})
	resp, err := client.Get(srv.URL + "/models")
	if resp != nil {
		resp.Body.Close()
	}
	if !errors.Is(err, netguard.ErrRedirectBlocked) {
		t.Fatalf("expected ErrRedirectBlocked on 302 redirect, got %v", err)
	}
}

func TestPinnedClient_BlocksCrossOrigin(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	opts := netguard.Options{AllowLoopbackForTest: true, Timeout: 5 * time.Second}
	target, err := netguard.CheckProviderURL(context.Background(), srv.URL, opts)
	if err != nil {
		t.Fatalf("CheckProviderURL: %v", err)
	}
	client := netguard.NewPinnedClient(target, opts)

	// Same origin succeeds
	resp, err := client.Get(srv.URL + "/ok")
	if err != nil {
		t.Fatalf("same-origin request failed: %v", err)
	}
	resp.Body.Close()

	// Different origin fails closed
	resp2, err := client.Get("http://127.0.0.1:1/other")
	if resp2 != nil {
		resp2.Body.Close()
	}
	if !errors.Is(err, netguard.ErrCrossOrigin) {
		t.Fatalf("expected ErrCrossOrigin, got %v", err)
	}
}

func TestReadBoundedAndErrorSnippet(t *testing.T) {
	data := bytes.Repeat([]byte("a"), 1024)
	got, err := netguard.ReadBounded(bytes.NewReader(data), int64(len(data)), 1024)
	if err != nil || len(got) != 1024 {
		t.Fatalf("expected exact limit to pass: len=%d err=%v", len(got), err)
	}
	if _, err := netguard.ReadBounded(bytes.NewReader(data), -1, 512); !errors.Is(err, netguard.ErrResponseTooLarge) {
		t.Fatalf("expected ErrResponseTooLarge, got %v", err)
	}

	dirty := "hello\x00\x07\x1b[31mworld" + strings.Repeat("x", 5000)
	snippet := netguard.ReadErrorSnippet(strings.NewReader(dirty), 64)
	if strings.ContainsAny(snippet, "\x00\x07\x1b") || len(snippet) > 64 {
		t.Fatalf("expected control chars stripped and bounded, got %q", snippet)
	}
}

func TestSanitizeDiagnosticText(t *testing.T) {
	secret := "sk-proj-SuperSecretKey1234567890"
	raw := `Authorization: Bearer ` + secret + ` failed at https://user:pass@api.test/v1?api_key=abc123 {"api_key":"xyz"} AIzaSyD1234567890`
	clean := netguard.SanitizeDiagnosticText(raw, secret)
	for _, leaked := range []string{"SuperSecret", "user:pass", "abc123", "xyz", "AIzaSyD1234567890"} {
		if strings.Contains(clean, leaked) {
			t.Fatalf("leaked %q in sanitized text: %s", leaked, clean)
		}
	}
}
