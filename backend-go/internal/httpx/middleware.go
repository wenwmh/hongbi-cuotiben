package httpx

import (
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// SecurityHeadersMiddleware sets default no-store caching and nosniff headers on every response.
func SecurityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

// RecoveryMiddleware catches panics and returns a clean 500 JSON envelope,
// while re-panicking http.ErrAbortHandler per net/http contract so committed
// streaming responses abort the connection instead of appending 500 JSON.
func RecoveryMiddleware(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					if rec == http.ErrAbortHandler {
						panic(http.ErrAbortHandler)
					}
					if logger != nil {
						logger.Error("panic recovered", "panic", rec, "method", r.Method, "path", r.URL.Path)
					}
					WriteJSON(w, http.StatusInternalServerError, errorEnvelope{Error: "服务执行失败"})
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

// CSRFMiddleware enforces same-origin Origin / Sec-Fetch-Site checks on all state-changing
// methods, strictly matching apps/api/src/index.ts:144-152.
func CSRFMiddleware(publicOrigin string, trustProxy []netip.Prefix) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodGet, http.MethodHead, http.MethodOptions:
				next.ServeHTTP(w, r)
				return
			}

			secValues := r.Header.Values("Sec-Fetch-Site")
			if len(secValues) > 1 {
				WriteJSON(w, http.StatusForbidden, errorEnvelope{Error: "没有权限"})
				return
			}
			secFetchSite := ""
			if len(secValues) == 1 {
				secFetchSite = secValues[0]
			}
			if secFetchSite != "" && secFetchSite != "same-origin" && secFetchSite != "none" {
				WriteJSON(w, http.StatusForbidden, errorEnvelope{Error: "没有权限"})
				return
			}

			allowed := publicOrigin
			if allowed == "" {
				allowed = RequestScheme(r, trustProxy) + "://" + r.Host
			}

			originValues := r.Header.Values("Origin")
			if len(originValues) > 1 {
				WriteJSON(w, http.StatusForbidden, errorEnvelope{Error: "没有权限"})
				return
			}
			origin := ""
			if len(originValues) == 1 {
				origin = originValues[0]
			}
			if origin != "" {
				if origin != allowed {
					WriteJSON(w, http.StatusForbidden, errorEnvelope{Error: "没有权限"})
					return
				}
			} else if secFetchSite != "same-origin" {
				WriteJSON(w, http.StatusForbidden, errorEnvelope{Error: "没有权限"})
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

// ClientIP resolves the caller IP while honoring X-Forwarded-For only from TRUST_PROXY CIDRs.
// All X-Forwarded-For headers are merged and scanned right-to-left, stopping immediately on the
// first untrusted or unparseable hop to prevent IP spoofing.
func ClientIP(r *http.Request, trustProxy []netip.Prefix) string {
	peerIP := parsePeerIP(r.RemoteAddr)
	if !peerIP.IsValid() {
		return r.RemoteAddr
	}
	if len(trustProxy) == 0 || !ipInPrefixes(peerIP, trustProxy) {
		return peerIP.String()
	}

	xffValues := r.Header.Values("X-Forwarded-For")
	if len(xffValues) == 0 {
		return peerIP.String()
	}
	xff := strings.TrimSpace(strings.Join(xffValues, ","))
	if xff == "" {
		return peerIP.String()
	}
	parts := strings.Split(xff, ",")
	lastValid := peerIP
	for i := len(parts) - 1; i >= 0; i-- {
		cand, err := netip.ParseAddr(strings.TrimSpace(parts[i]))
		if err != nil {
			break
		}
		cand = cand.Unmap()
		if !ipInPrefixes(cand, trustProxy) {
			return cand.String()
		}
		lastValid = cand
	}
	return lastValid.String()
}

// RequestScheme determines "http" or "https", honoring the rightmost non-empty X-Forwarded-Proto
// entry only when the immediate peer is within TRUST_PROXY CIDRs.
func RequestScheme(r *http.Request, trustProxy []netip.Prefix) string {
	peerIP := parsePeerIP(r.RemoteAddr)
	if peerIP.IsValid() && len(trustProxy) > 0 && ipInPrefixes(peerIP, trustProxy) {
		xfpValues := r.Header.Values("X-Forwarded-Proto")
		if len(xfpValues) > 0 {
			parts := strings.Split(strings.Join(xfpValues, ","), ",")
			for i := len(parts) - 1; i >= 0; i-- {
				xfp := strings.TrimSpace(parts[i])
				if xfp == "" {
					continue
				}
				if strings.EqualFold(xfp, "https") {
					return "https"
				}
				if strings.EqualFold(xfp, "http") {
					return "http"
				}
				break
			}
		}
	}
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

func parsePeerIP(remoteAddr string) netip.Addr {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	host = strings.Trim(host, "[]")
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}
	}
	return addr.Unmap()
}

func ipInPrefixes(addr netip.Addr, prefixes []netip.Prefix) bool {
	addr = addr.Unmap()
	for _, pfx := range prefixes {
		if pfx.Contains(addr) {
			return true
		}
	}
	return false
}
