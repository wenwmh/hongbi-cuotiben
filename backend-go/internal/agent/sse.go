package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

const (
	maxSSELineBytes        = 4 * 1024 * 1024
	maxSSEEventBytes       = 4 * 1024 * 1024
	maxSSEStreamBytes      = 16 * 1024 * 1024
	maxStreamBlocksPerTurn = 256
	maxStreamAccumBytes    = 8 * 1024 * 1024
	maxJSONErrorBodySize   = 1 * 1024 * 1024
)

var (
	errSSELineTooLarge = &ProviderError{
		Status:   502,
		Category: "upstream_or_parse",
		Message:  "上游模型单行流式数据超出大小限制，已中止连接",
	}
	errSSEEventTooLarge = &ProviderError{
		Status:   502,
		Category: "upstream_or_parse",
		Message:  "上游模型单条流式事件超出大小限制，已中止连接",
	}
	errSSEStreamTooLarge = &ProviderError{
		Status:   502,
		Category: "upstream_or_parse",
		Message:  "上游模型流式响应超出大小限制，已中止连接",
	}
	errStreamAccumLimit = &ProviderError{
		Status:   502,
		Category: "upstream_or_parse",
		Message:  "上游模型单轮输出超出内存安全上限，已中止连接",
	}
)

type limitedSSEReader struct {
	r         io.Reader
	remaining int64
}

func (l *limitedSSEReader) Read(p []byte) (int, error) {
	if l.remaining <= 0 {
		var probe [1]byte
		n, err := l.r.Read(probe[:])
		if n > 0 {
			return 0, errSSEStreamTooLarge
		}
		if err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > l.remaining {
		p = p[:l.remaining]
	}
	n, err := l.r.Read(p)
	l.remaining -= int64(n)
	return n, err
}

type streamBudget struct {
	accumBytes int
}

func (b *streamBudget) addBytes(n int) error {
	if n <= 0 {
		return nil
	}
	b.accumBytes += n
	if b.accumBytes > maxStreamAccumBytes {
		return errStreamAccumLimit
	}
	return nil
}

func (b *streamBudget) checkBlocks(count int) error {
	if count > maxStreamBlocksPerTurn {
		return errStreamAccumLimit
	}
	return nil
}

func unmarshalToolArgsMap(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return map[string]any{}
	}
	return obj
}

// SSEEvent holds one parsed Server-Sent Events block.
type SSEEvent struct {
	Event string
	Data  []string
}

// ReadSSEEvents streams SSE events from r until EOF, invoking handle for each event block.
// Supports both \r\n and \n delimiters and tolerates missing trailing blank line at EOF.
func ReadSSEEvents(ctx context.Context, r io.Reader, handle func(ev SSEEvent) error) error {
	br := bufio.NewReaderSize(&limitedSSEReader{r: r, remaining: maxSSEStreamBytes}, 64*1024)
	var cur SSEEvent
	eventBytes := 0

	flush := func() error {
		if len(cur.Data) == 0 && cur.Event == "" {
			return nil
		}
		ev := cur
		cur = SSEEvent{}
		eventBytes = 0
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
				eventBytes += len(val)
				if eventBytes > maxSSEEventBytes {
					return errSSEEventTooLarge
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
				return "", errSSELineTooLarge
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
		return nil, ClassifyTransportError(err, secretKey)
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
			return nil, ClassifyTransportError(readErr, secretKey)
		}
		if jsonErr := ExtractJSONTopLevelError(raw, secretKey); jsonErr != nil {
			return nil, jsonErr
		}
		return nil, &ProviderError{
			Status:   502,
			Category: "upstream_or_parse",
			Message:  "上游模型接口返回了非流式 JSON 响应，未返回预期 SSE 流",
		}
	}
	return resp, nil
}
