package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

const (
	maxSSELineBytes      = 8 * 1024 * 1024
	maxJSONErrorBodySize = 1 * 1024 * 1024
)

// SSEEvent holds one parsed Server-Sent Events block.
type SSEEvent struct {
	Event string
	Data  []string
}

// ReadSSEEvents streams SSE events from r until EOF, invoking handle for each event block.
// Supports both \r\n and \n delimiters and tolerates missing trailing blank line at EOF.
func ReadSSEEvents(ctx context.Context, r io.Reader, handle func(ev SSEEvent) error) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var cur SSEEvent

	flush := func() error {
		if len(cur.Data) == 0 && cur.Event == "" {
			return nil
		}
		ev := cur
		cur = SSEEvent{}
		if len(ev.Data) == 0 {
			return nil
		}
		return handle(ev)
	}

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, err := readLineBounded(br, maxSSELineBytes)
		if err != nil && err != io.EOF {
			return err
		}
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			if ferr := flush(); ferr != nil {
				return ferr
			}
		} else if !strings.HasPrefix(trimmed, ":") {
			if strings.HasPrefix(trimmed, "event:") {
				cur.Event = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
			} else if strings.HasPrefix(trimmed, "data:") {
				val := strings.TrimPrefix(trimmed, "data:")
				if strings.HasPrefix(val, " ") {
					val = val[1:]
				}
				cur.Data = append(cur.Data, val)
			}
		}
		if err == io.EOF {
			return flush()
		}
	}
}

func readLineBounded(br *bufio.Reader, limit int) (string, error) {
	var buf bytes.Buffer
	for {
		frag, isPrefix, err := br.ReadLine()
		if len(frag) > 0 {
			if buf.Len()+len(frag) > limit {
				return "", fmt.Errorf("SSE line exceeds %d bytes", limit)
			}
			buf.Write(frag)
		}
		if err != nil {
			return buf.String(), err
		}
		if !isPrefix {
			return buf.String(), nil
		}
	}
}

// dispatchSSEJSON invokes process on joined data lines; if JSON decoding fails on multi-line
// data (non-standard proxies omitting blank lines), retries each line individually.
func dispatchSSEJSON(ev SSEEvent, process func(raw string) error) error {
	if len(ev.Data) == 0 {
		return nil
	}
	if len(ev.Data) == 1 {
		s := strings.TrimSpace(ev.Data[0])
		if s == "" || s == "[DONE]" {
			return nil
		}
		return process(s)
	}
	joined := strings.TrimSpace(strings.Join(ev.Data, "\n"))
	if joined == "" || joined == "[DONE]" {
		return nil
	}
	if json.Valid([]byte(joined)) {
		return process(joined)
	}
	for _, line := range ev.Data {
		s := strings.TrimSpace(line)
		if s == "" || s == "[DONE]" {
			continue
		}
		if err := process(s); err != nil {
			return err
		}
	}
	return nil
}

// doStreamPOST executes a streaming POST request with pre-connect-only retry and HTTP 200
// JSON error detection. Caller MUST close the returned response body when err == nil.
func doStreamPOST(
	ctx context.Context,
	client *http.Client,
	targetURL string,
	headers map[string]string,
	payload []byte,
	secretKey string,
) (*http.Response, error) {
	resp, err := DoPreConnectRetry(ctx, DefaultPreConnectMaxRetries, time.Duration(DefaultPreConnectBaseDelayMs)*time.Millisecond, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(payload))
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "text/event-stream, application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		return client.Do(req)
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, SanitizeUpstreamError(err.Error(), secretKey, 0)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := netguard.ReadErrorSnippet(resp.Body, 4096)
		_ = resp.Body.Close()
		pe := SanitizeUpstreamError(snippet, secretKey, resp.StatusCode)
		if pe.RawDetail == "" {
			pe.RawDetail = snippet
		}
		return nil, pe
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "application/json") && !strings.Contains(ct, "text/event-stream") {
		raw, readErr := netguard.ReadBounded(resp.Body, resp.ContentLength, maxJSONErrorBodySize)
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, SanitizeUpstreamError(readErr.Error(), secretKey, 0)
		}
		if jsonErr := ExtractJSONTopLevelError(raw, secretKey); jsonErr != nil {
			return nil, jsonErr
		}
		// Wrap non-streaming JSON body back so adapters can still handle non-SSE fallback if desired.
		resp.Body = io.NopCloser(bytes.NewReader(raw))
	}
	return resp, nil
}
