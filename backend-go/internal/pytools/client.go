package pytools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"
)

const (
	defaultTimeout      = 90 * time.Second
	defaultMaxRespBytes = 16 * 1024 * 1024
	maxErrorBodyBytes   = 1024
	maxErrorDetailUTF16 = 200
)

// Client communicates with services/py-tools over either TCP HTTP or Unix Domain Socket.
type Client struct {
	baseURL      string
	udsPath      string
	httpClient   *http.Client
	maxRespBytes int64
}

// Config configures the py-tools transport. When UDSPath is non-empty (either "unix:///path"
// or "/path"), all HTTP requests are sent over the Unix Domain Socket.
type Config struct {
	BaseURL      string
	UDSPath      string
	Timeout      time.Duration
	MaxRespBytes int64
}

// NewClient creates a Client supporting both TCP http://py-tools:8010 and unix:///run/py-tools/py.sock.
func NewClient(cfg Config) (*Client, error) {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	maxResp := cfg.MaxRespBytes
	if maxResp <= 0 {
		maxResp = defaultMaxRespBytes
	}

	transport := &http.Transport{
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: timeout,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
	}

	uds := strings.TrimSpace(cfg.UDSPath)
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")

	if uds == "" && strings.HasPrefix(baseURL, "unix://") {
		uds = baseURL
		baseURL = ""
	}

	if uds != "" {
		sockPath := strings.TrimPrefix(uds, "unix://")
		if sockPath == "" {
			return nil, errors.New("empty PY_TOOLS_UDS socket path")
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", sockPath)
		}
		baseURL = "http://py-tools"
		uds = sockPath
	} else {
		if baseURL == "" {
			baseURL = "http://py-tools:8010"
		}
		if !strings.HasPrefix(baseURL, "http://") && !strings.HasPrefix(baseURL, "https://") {
			return nil, fmt.Errorf("invalid PY_TOOLS_URL %q", baseURL)
		}
	}

	return &Client{
		baseURL:      baseURL,
		udsPath:      uds,
		maxRespBytes: maxResp,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   timeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// UsesUDS reports whether this client communicates via Unix Domain Socket.
func (c *Client) UsesUDS() bool {
	return c.udsPath != ""
}

// Endpoint returns the configured UDS path or TCP base URL for diagnostics.
func (c *Client) Endpoint() string {
	if c.udsPath != "" {
		return "unix://" + c.udsPath
	}
	return c.baseURL
}

// Health calls GET /health on py-tools.
func (c *Client) Health(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/health", nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("py-tools health: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("py-tools health status %d", resp.StatusCode)
	}
	return nil
}

// PostJSON sends a JSON payload to path and decodes the JSON response into out.
func (c *Client) PostJSON(ctx context.Context, path string, in, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return fmt.Errorf("marshal py-tools request: %w", err)
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("py-tools %s: %w", path, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := readSanitizedErrorDetail(resp.Body)
		if detail != "" {
			return fmt.Errorf("py-tools %s returned HTTP %d: %s", path, resp.StatusCode, detail)
		}
		return fmt.Errorf("py-tools %s returned HTTP %d", path, resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, c.maxRespBytes+1))
	if err != nil {
		return fmt.Errorf("read py-tools %s response: %w", path, err)
	}
	if int64(len(body)) > c.maxRespBytes {
		return fmt.Errorf("py-tools %s response exceeds %d bytes", path, c.maxRespBytes)
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("decode py-tools %s response: %w", path, err)
		}
	}
	return nil
}

// readSanitizedErrorDetail mirrors packages/grading-core/src/py.ts readErrorDetail:
// reads at most 1024 bytes, extracts JSON "detail" (string or FastAPI validation list) or "error",
// strips/rejects control characters, and bounds length to <= 200 UTF-16 code units.
func readSanitizedErrorDetail(r io.Reader) string {
	raw, err := io.ReadAll(io.LimitReader(r, maxErrorBodyBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxErrorBodyBytes {
		return ""
	}
	var parsed struct {
		Detail json.RawMessage `json:"detail"`
		Error  *string         `json:"error"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ""
	}
	var extracted string
	if len(parsed.Detail) > 0 {
		var detailStr string
		if json.Unmarshal(parsed.Detail, &detailStr) == nil {
			extracted = detailStr
		} else {
			var detailItems []struct {
				Loc []any  `json:"loc"`
				Msg string `json:"msg"`
			}
			if json.Unmarshal(parsed.Detail, &detailItems) == nil && len(detailItems) > 0 {
				parts := make([]string, 0, min(3, len(detailItems)))
				for i := 0; i < len(detailItems) && i < 3; i++ {
					var locParts []string
					for _, seg := range detailItems[i].Loc {
						s := fmt.Sprint(seg)
						if s != "" && s != "body" {
							locParts = append(locParts, s)
						}
					}
					if len(locParts) > 0 {
						parts = append(parts, strings.Join(locParts, ".")+": "+detailItems[i].Msg)
					} else if detailItems[i].Msg != "" {
						parts = append(parts, detailItems[i].Msg)
					}
				}
				extracted = strings.Join(parts, "; ")
			}
		}
	}
	if strings.TrimSpace(extracted) == "" && parsed.Error != nil {
		extracted = *parsed.Error
	}
	trimmed := strings.TrimSpace(extracted)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	units := 0
	for _, ch := range trimmed {
		if ch <= 0x1f || (ch >= 0x7f && ch <= 0x9f) || ch == 0x2028 || ch == 0x2029 {
			continue
		}
		rl := utf16.RuneLen(ch)
		if rl < 0 {
			rl = 1
		}
		if units+rl > maxErrorDetailUTF16 {
			break
		}
		b.WriteRune(ch)
		units += rl
	}
	return strings.TrimSpace(b.String())
}

// Close releases idle connections held by the underlying HTTP transport.
func (c *Client) Close() {
	c.httpClient.CloseIdleConnections()
}
