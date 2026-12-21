package netguard

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

const (
	DefaultTimeout         = 30 * time.Second
	DefaultDNSTimeout      = 5 * time.Second
	DefaultDialTimeout     = 10 * time.Second
	DefaultErrorBodyLimit  = 4 * 1024
	DefaultJSONBodyLimit   = 8 * 1024 * 1024
	DefaultMaxResponseRead = 25 * 1024 * 1024
)

// LookupIPFunc resolves a hostname to IP addresses.
type LookupIPFunc func(ctx context.Context, host string) ([]netip.Addr, error)

// Options configures SSRF validation and outbound HTTP transport behavior.
type Options struct {
	// AllowPrivate permits http:// and private/loopback/Fake-IP ranges (for admin-owned providers).
	// Cloud metadata (169.254.0.0/16), link-local (fe80::/10), CGNAT (100.64.0.0/10),
	// multicast, broadcast, and unspecified ranges remain strictly blocked even when true.
	AllowPrivate bool

	// Timeout sets the total HTTP request timeout (defaults to DefaultTimeout).
	Timeout time.Duration
	// DNSTimeout sets the bounded DNS resolution timeout (defaults to DefaultDNSTimeout).
	DNSTimeout time.Duration
	// DialTimeout sets the TCP dial timeout (defaults to DefaultDialTimeout).
	DialTimeout time.Duration

	// LookupIP overrides DNS resolution (primarily for unit tests).
	LookupIP LookupIPFunc
	// AllowLoopbackForTest permits loopback targets in unit tests (production MUST leave false).
	AllowLoopbackForTest bool
	// BlockedPorts blocks specific destination TCP ports even when AllowPrivate is true
	// (e.g. PostgreSQL 5432, Redis 6379, py-tools 8010, API 8082/8083).
	BlockedPorts []uint16
	// BlockedOrigins blocks specific canonical origins (e.g. PyToolsURL) even when AllowPrivate is true.
	BlockedOrigins []string
}

// ValidatedTarget holds a validated provider URL and its pinned, SSRF-checked IP addresses.
type ValidatedTarget struct {
	URL    *url.URL
	Host   string
	Origin string
	Addrs  []netip.Addr
}

func (o Options) resolveTimeout() time.Duration {
	if o.Timeout > 0 {
		return o.Timeout
	}
	return DefaultTimeout
}

func (o Options) resolveDNSTimeout() time.Duration {
	if o.DNSTimeout > 0 {
		return o.DNSTimeout
	}
	return DefaultDNSTimeout
}

func (o Options) resolveDialTimeout() time.Duration {
	if o.DialTimeout > 0 {
		return o.DialTimeout
	}
	return DefaultDialTimeout
}

func (o Options) lookupHost(ctx context.Context, host string) ([]netip.Addr, error) {
	dnsCtx, cancel := context.WithTimeout(ctx, o.resolveDNSTimeout())
	defer cancel()

	var addrs []netip.Addr
	var err error
	if o.LookupIP != nil {
		addrs, err = o.LookupIP(dnsCtx, host)
	} else {
		addrs, err = net.DefaultResolver.LookupNetIP(dnsCtx, "ip", host)
	}
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(dnsCtx.Err(), context.DeadlineExceeded) {
			return nil, &ProviderURLError{
				Message: "模型地址解析超时",
				Cause:   ErrDNSTimeout,
			}
		}
		return nil, &ProviderURLError{
			Message: "模型地址域名解析失败（请检查服务地址拼写或当前网络 DNS 设置）",
			Cause:   fmt.Errorf("%w: %v", ErrDNSLookupFailed, err),
		}
	}
	return addrs, nil
}

// CheckProviderURL parses, validates scheme/format/hostname/port/blocked targets,
// resolves DNS with bounded timeout, and validates EVERY resolved IP address against SSRF rules.
func CheckProviderURL(ctx context.Context, raw string, opts Options) (*ValidatedTarget, error) {
	u, port, err := ValidateURLSyntax(raw, 0)
	if err != nil {
		return nil, err
	}

	scheme := strings.ToLower(u.Scheme)
	allowHTTP := opts.AllowPrivate || opts.AllowLoopbackForTest
	schemeAllowed := scheme == "https" || (allowHTTP && scheme == "http")
	if !schemeAllowed || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		msg := "模型地址协议或格式不安全：普通教师仅支持 https:// 服务地址，且不可包含账号密码、查询参数或锚点"
		if opts.AllowPrivate {
			msg = "模型地址协议或格式不安全：仅支持 http:// 或 https:// 服务地址，且不可包含账号密码、查询参数或锚点"
		}
		return nil, &ProviderURLError{
			Message: msg,
			Cause:   ErrUnsafeScheme,
		}
	}

	if err := checkBlockedPortAndOrigin(u, port, opts); err != nil {
		return nil, err
	}

	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return nil, invalidURLError()
	}

	parsedIP, isIPLiteral := parseAddrLoose(host)
	if !opts.AllowPrivate && !opts.AllowLoopbackForTest {
		if host == "localhost" ||
			strings.HasSuffix(host, ".localhost") ||
			strings.HasSuffix(host, ".local") ||
			(!strings.Contains(host, ".") && !isIPLiteral) {
			return nil, &ProviderURLError{
				Message: "禁止访问内网模型地址：普通教师不可接入 localhost 或局域网地址（本机服务请由管理员接入）",
				Cause:   ErrPrivateAddress,
			}
		}
	}

	var rawAddrs []netip.Addr
	if isIPLiteral {
		rawAddrs = []netip.Addr{parsedIP}
	} else {
		rawAddrs, err = opts.lookupHost(ctx, host)
		if err != nil {
			return nil, err
		}
	}

	validAddrs, err := CheckIPs(rawAddrs, opts.AllowPrivate, opts.AllowLoopbackForTest)
	if err != nil {
		return nil, err
	}

	return &ValidatedTarget{
		URL:    u,
		Host:   host,
		Origin: CanonicalOrigin(u),
		Addrs:  validAddrs,
	}, nil
}

func parseAddrLoose(host string) (netip.Addr, bool) {
	cleaned := strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	addr, err := netip.ParseAddr(cleaned)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr, true
}

// NewClient constructs an SSRF-immune *http.Client that resolves DNS inside DialContext,
// validates EVERY resolved IP, dials validated literal IP:port directly, disables proxies,
// and blocks all HTTP redirects.
func NewClient(opts Options) *http.Client {
	dialer := &net.Dialer{
		Timeout:   opts.resolveDialTimeout(),
		KeepAlive: 30 * time.Second,
	}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
			}
			if err := checkBlockedDialPort(port, opts); err != nil {
				return nil, err
			}
			var rawAddrs []netip.Addr
			if ip, ok := parseAddrLoose(host); ok {
				rawAddrs = []netip.Addr{ip}
			} else {
				rawAddrs, err = opts.lookupHost(ctx, strings.ToLower(strings.TrimSuffix(host, ".")))
				if err != nil {
					return nil, err
				}
			}
			validAddrs, err := CheckIPs(rawAddrs, opts.AllowPrivate, opts.AllowLoopbackForTest)
			if err != nil {
				return nil, err
			}
			return dialValidatedAddrs(ctx, dialer, network, port, validAddrs)
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}

	return &http.Client{
		Transport: &policyGuardTransport{
			base: tr,
			opts: opts,
		},
		Timeout: opts.resolveTimeout(),
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return ErrRedirectBlocked
		},
	}
}

// NewPinnedClient constructs an SSRF-immune *http.Client locked to a pre-validated target's
// origin and resolved literal IPs — completely eliminating DNS rebinding TOCTOU races.
func NewPinnedClient(target *ValidatedTarget, opts Options) *http.Client {
	dialer := &net.Dialer{
		Timeout:   opts.resolveDialTimeout(),
		KeepAlive: 30 * time.Second,
	}
	pinnedAddrs := append([]netip.Addr(nil), target.Addrs...)
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			_, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
			}
			if err := checkBlockedDialPort(port, opts); err != nil {
				return nil, err
			}
			validAddrs, err := CheckIPs(pinnedAddrs, opts.AllowPrivate, opts.AllowLoopbackForTest)
			if err != nil {
				return nil, err
			}
			return dialValidatedAddrs(ctx, dialer, network, port, validAddrs)
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          8,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}

	return &http.Client{
		Transport: &originLockedTransport{
			base:          tr,
			allowedOrigin: target.Origin,
			opts:          opts,
		},
		Timeout: opts.resolveTimeout(),
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return ErrRedirectBlocked
		},
	}
}

func validateRequestPolicy(req *http.Request, opts Options) error {
	if req == nil || req.URL == nil || req.URL.Host == "" {
		return invalidURLError()
	}
	scheme := strings.ToLower(req.URL.Scheme)
	allowHTTP := opts.AllowPrivate || opts.AllowLoopbackForTest
	schemeAllowed := scheme == "https" || (allowHTTP && scheme == "http")
	if !schemeAllowed || req.URL.User != nil {
		msg := "模型地址协议或格式不安全：普通教师仅支持 https:// 服务地址，且不可包含账号密码"
		if opts.AllowPrivate {
			msg = "模型地址协议或格式不安全：仅支持 http:// 或 https:// 服务地址，且不可包含账号密码"
		}
		return &ProviderURLError{
			Message: msg,
			Cause:   ErrUnsafeScheme,
		}
	}
	port, ok := effectiveURLPort(req.URL)
	if !ok {
		return invalidURLError()
	}
	return checkBlockedPortAndOrigin(req.URL, port, opts)
}

type policyGuardTransport struct {
	base *http.Transport
	opts Options
}

func (t *policyGuardTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := validateRequestPolicy(req, t.opts); err != nil {
		return nil, err
	}
	return t.base.RoundTrip(req)
}

func (t *policyGuardTransport) CloseIdleConnections() {
	t.base.CloseIdleConnections()
}

type originLockedTransport struct {
	base          *http.Transport
	allowedOrigin string
	opts          Options
}

func (t *originLockedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := validateRequestPolicy(req, t.opts); err != nil {
		return nil, err
	}
	if CanonicalOrigin(req.URL) != t.allowedOrigin {
		return nil, &ProviderURLError{
			Message: "禁止跨源访问未授权地址",
			Cause:   ErrCrossOrigin,
		}
	}
	return t.base.RoundTrip(req)
}

func (t *originLockedTransport) CloseIdleConnections() {
	t.base.CloseIdleConnections()
}

func dialValidatedAddrs(
	ctx context.Context,
	dialer *net.Dialer,
	network, port string,
	addrs []netip.Addr,
) (net.Conn, error) {
	var lastErr error
	for _, ip := range addrs {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		return nil, ErrDNSLookupFailed
	}
	return nil, lastErr
}
