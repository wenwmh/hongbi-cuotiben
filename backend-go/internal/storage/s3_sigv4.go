package storage

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
)

const emptyPayloadSHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

var s3BucketNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{1,61}[a-zA-Z0-9]$`)

func validateBucketName(bucket string) error {
	if !s3BucketNameRe.MatchString(bucket) || strings.Contains(bucket, "..") {
		return fmt.Errorf("s3 storage: invalid S3_BUCKET %q", bucket)
	}
	return nil
}

type s3Credentials struct {
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
	Region          string
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}

func deriveSigV4Key(secret, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secret), dateStamp)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, service)
	return hmacSHA256(kService, "aws4_request")
}

// sigV4Escape implements AWS SigV4 RFC 3986 URI encoding (uppercase hex, space -> %20).
func sigV4Escape(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func canonicalURIPath(rawPath string) string {
	if rawPath == "" || rawPath == "/" {
		return "/"
	}
	if !strings.HasPrefix(rawPath, "/") {
		rawPath = "/" + rawPath
	}
	parts := strings.Split(rawPath, "/")
	for i, seg := range parts {
		parts[i] = sigV4Escape(seg)
	}
	return strings.Join(parts, "/")
}

func canonicalQueryString(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	type kv struct{ k, v string }
	var pairs []kv
	for k, vals := range q {
		ek := sigV4Escape(k)
		if len(vals) == 0 {
			pairs = append(pairs, kv{k: ek, v: ""})
			continue
		}
		for _, v := range vals {
			pairs = append(pairs, kv{k: ek, v: sigV4Escape(v)})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.k)
		b.WriteByte('=')
		b.WriteString(p.v)
	}
	return b.String()
}

func collapseHeaderWhitespace(v string) string {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return ""
	}
	return strings.Join(strings.Fields(trimmed), " ")
}

// signS3Request signs req in-place using AWS Signature Version 4 for service "s3".
func signS3Request(req *http.Request, creds s3Credentials, payloadHash string, now time.Time) {
	if payloadHash == "" {
		payloadHash = emptyPayloadSHA256
	}
	utc := now.UTC()
	amzDate := utc.Format("20060102T150405Z")
	dateStamp := utc.Format("20060102")

	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	req.Host = host

	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	if creds.SessionToken != "" {
		req.Header.Set("X-Amz-Security-Token", creds.SessionToken)
	}

	canURI := canonicalURIPath(req.URL.Path)
	req.URL.RawPath = canURI
	canQuery := canonicalQueryString(req.URL.Query())

	headerMap := map[string]string{
		"host":                 collapseHeaderWhitespace(host),
		"x-amz-content-sha256": collapseHeaderWhitespace(payloadHash),
		"x-amz-date":           amzDate,
	}
	for _, opt := range []string{"Content-Type", "If-Match", "Range", "X-Amz-Security-Token"} {
		if v := req.Header.Get(opt); v != "" {
			headerMap[strings.ToLower(opt)] = collapseHeaderWhitespace(v)
		}
	}

	names := make([]string, 0, len(headerMap))
	for k := range headerMap {
		names = append(names, k)
	}
	sort.Strings(names)

	var canHeaders strings.Builder
	for _, k := range names {
		canHeaders.WriteString(k)
		canHeaders.WriteByte(':')
		canHeaders.WriteString(headerMap[k])
		canHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")

	canReq := strings.Join([]string{
		req.Method,
		canURI,
		canQuery,
		canHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, creds.Region)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256HexBytes([]byte(canReq)),
	}, "\n")

	sigKey := deriveSigV4Key(creds.SecretAccessKey, dateStamp, creds.Region, "s3")
	sig := hex.EncodeToString(hmacSHA256(sigKey, stringToSign))

	authHeader := fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		creds.AccessKeyID,
		scope,
		signedHeaders,
		sig,
	)
	req.Header.Set("Authorization", authHeader)
}

func redactSecrets(msg string, secrets ...string) string {
	out := msg
	for _, sec := range secrets {
		s := strings.TrimSpace(sec)
		if s != "" {
			out = strings.ReplaceAll(out, s, "[REDACTED]")
		}
	}
	return out
}
