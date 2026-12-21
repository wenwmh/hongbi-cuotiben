package netguard

import (
	"errors"
	"net/netip"
)

var (
	ErrInvalidURL        = errors.New("invalid provider URL")
	ErrUnsafeScheme      = errors.New("unsafe provider URL scheme or format")
	ErrPrivateAddress    = errors.New("private or non-public address blocked")
	ErrFakeIPAddress     = errors.New("proxy fake-ip address blocked")
	ErrRestrictedAddress = errors.New("restricted address range blocked")
	ErrDNSLookupFailed   = errors.New("dns lookup failed")
	ErrDNSTimeout        = errors.New("dns lookup timed out")
	ErrRedirectBlocked   = errors.New("http redirects are disabled for outbound requests")
	ErrCrossOrigin       = errors.New("cross-origin outbound request blocked")
	ErrResponseTooLarge  = errors.New("upstream response exceeds byte limit")
)

// ProviderURLError wraps a user-facing Chinese validation message with a sentinel error.
type ProviderURLError struct {
	Message string
	Cause   error
}

func (e *ProviderURLError) Error() string { return e.Message }
func (e *ProviderURLError) Unwrap() error { return e.Cause }

var (
	// Always blocked even when AllowPrivate is true (matches packages/grading-core/src/security.ts).
	alwaysBlockedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),          // Unspecified / "this network"
		netip.MustParsePrefix("100.64.0.0/10"),      // CGNAT (RFC 6598)
		netip.MustParsePrefix("169.254.0.0/16"),     // IPv4 link-local / cloud metadata
		netip.MustParsePrefix("224.0.0.0/4"),        // IPv4 multicast
		netip.MustParsePrefix("255.255.255.255/32"), // IPv4 broadcast
		netip.MustParsePrefix("::/128"),             // IPv6 unspecified
		netip.MustParsePrefix("fe80::/10"),          // IPv6 link-local
		netip.MustParsePrefix("ff00::/8"),           // IPv6 multicast
	}

	fakeIPPrefix = netip.MustParsePrefix("198.18.0.0/15") // Benchmark / Clash Fake-IP

	loopbackPrefixes = []netip.Prefix{
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("::1/128"),
	}

	privateOrReservedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),      // RFC 1918
		netip.MustParsePrefix("172.16.0.0/12"),   // RFC 1918
		netip.MustParsePrefix("192.168.0.0/16"),  // RFC 1918
		netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
		netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
		netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
		netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
		netip.MustParsePrefix("240.0.0.0/4"),     // Class E reserved
		netip.MustParsePrefix("fc00::/7"),        // IPv6 ULA
		netip.MustParsePrefix("100::/64"),        // IPv6 discard
		netip.MustParsePrefix("64:ff9b::/96"),    // NAT64 well-known
		netip.MustParsePrefix("64:ff9b:1::/48"),  // NAT64 local-use
		netip.MustParsePrefix("2001::/32"),       // Teredo
		netip.MustParsePrefix("2001:db8::/32"),   // IPv6 documentation
		netip.MustParsePrefix("2002::/16"),       // 6to4
	}

	globalIPv6Unicast = netip.MustParsePrefix("2000::/3")
)

func matchesAny(addr netip.Addr, prefixes []netip.Prefix) bool {
	for _, p := range prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// IsFakeIP reports whether addr (after unmapping IPv4-in-IPv6) lies in 198.18.0.0/15.
func IsFakeIP(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	return fakeIPPrefix.Contains(addr.Unmap())
}

// IsLoopback reports whether addr (after unmapping IPv4-in-IPv6) is a loopback address.
func IsLoopback(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	return matchesAny(addr.Unmap(), loopbackPrefixes)
}

// CheckIP validates a single resolved IP address against SSRF policy.
// Always unmaps IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 -> 127.0.0.1) first.
func CheckIP(addr netip.Addr, allowPrivate, allowLoopbackForTest bool) error {
	if !addr.IsValid() || addr.Zone() != "" {
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：目标地址格式无效",
			Cause:   ErrRestrictedAddress,
		}
	}
	u := addr.Unmap()

	if matchesAny(u, alwaysBlockedPrefixes) {
		if allowPrivate {
			return &ProviderURLError{
				Message: "禁止访问非公网模型地址：目标地址属于链路本地、组播或保留网段，无法接入",
				Cause:   ErrRestrictedAddress,
			}
		}
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：目标域名指向内网或保留网段，普通教师账号无法接入",
			Cause:   ErrRestrictedAddress,
		}
	}

	if IsLoopback(u) {
		if allowPrivate || allowLoopbackForTest {
			return nil
		}
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：目标域名指向内网或保留网段，普通教师账号无法接入",
			Cause:   ErrPrivateAddress,
		}
	}

	if IsFakeIP(u) {
		if allowPrivate {
			return nil
		}
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：域名解析到了本机代理虚拟网段（198.18.x.x / Fake-IP），请改由管理员接入，或将域名加入代理 fake-ip-filter 后重试",
			Cause:   ErrFakeIPAddress,
		}
	}

	if matchesAny(u, privateOrReservedPrefixes) {
		if allowPrivate {
			return nil
		}
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：目标域名指向内网或保留网段，普通教师账号无法接入",
			Cause:   ErrPrivateAddress,
		}
	}

	// For IPv6, require global unicast 2000::/3 unless allowPrivate is explicitly set.
	if u.Is6() && !globalIPv6Unicast.Contains(u) {
		if allowPrivate {
			return nil
		}
		return &ProviderURLError{
			Message: "禁止访问非公网模型地址：目标域名指向内网或保留网段，普通教师账号无法接入",
			Cause:   ErrPrivateAddress,
		}
	}

	return nil
}

// CheckIPs validates every address in addrs; if ANY address fails policy, the whole set is rejected.
func CheckIPs(addrs []netip.Addr, allowPrivate, allowLoopbackForTest bool) ([]netip.Addr, error) {
	if len(addrs) == 0 {
		return nil, &ProviderURLError{
			Message: "模型地址域名解析失败（请检查服务地址拼写或当前网络 DNS 设置）",
			Cause:   ErrDNSLookupFailed,
		}
	}
	var firstErr error
	var fakeIPErr error
	out := make([]netip.Addr, 0, len(addrs))
	for _, a := range addrs {
		if err := CheckIP(a, allowPrivate, allowLoopbackForTest); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			if errors.Is(err, ErrFakeIPAddress) && fakeIPErr == nil {
				fakeIPErr = err
			}
			continue
		}
		out = append(out, a.Unmap())
	}
	if fakeIPErr != nil {
		return nil, fakeIPErr
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return out, nil
}
