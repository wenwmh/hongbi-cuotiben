package config

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode/utf16"
)

// BrandConfig matches @hongbi/schema brandConfig & DEFAULT_BRAND_CONFIG.
type BrandConfig struct {
	Name     string `json:"name"`
	Mark     string `json:"mark"`
	Slogan   string `json:"slogan"`
	Subtitle string `json:"subtitle"`
}

var DefaultBrandConfig = BrandConfig{
	Name:     "唯智学鉴工坊",
	Mark:     "唯",
	Slogan:   "错题有章法，学习更轻松",
	Subtitle: "智能整卷阅卷 · 电子题库 · 个人错题本",
}

// Config holds runtime configuration compatible with production .env and Go extensions.
type Config struct {
	Host string
	Port int

	DatabaseURL          string
	PGMaxConns           int32
	PGMinConns           int32
	PGStatementTimeoutMs int
	PGLockTimeoutMs      int
	PGIdleInTxTimeoutMs  int

	KeyEncryptionKey string
	PublicOrigin     string
	CookieSecure     bool
	TrustProxy       []netip.Prefix

	StorageDriver     string
	LocalStorageDir   string
	S3Bucket          string
	S3Endpoint        string
	S3Prefix          string
	S3Region          string
	S3PathStyle       bool
	S3AccessKeyID     string
	S3SecretAccessKey string

	PyToolsURL string
	PyToolsUDS string

	Brand                  BrandConfig
	TeacherInviteCode      string
	AllowRegistration      bool
	BootstrapAdminUsername string
	BootstrapAdminPassword string

	RiverWorkersEnabled     bool
	RiverDefaultConcurrency int
	RiverAnchorConcurrency  int
}

// LookupFunc abstracts environment variable lookup for deterministic testing.
type LookupFunc func(key string) (string, bool)

// Load reads configuration from the process environment.
func Load() (*Config, error) {
	return LoadFrom(os.LookupEnv)
}

// LoadFrom parses and validates configuration from an arbitrary lookup source.
func LoadFrom(lookup LookupFunc) (*Config, error) {
	get := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := lookup(k); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	getRaw := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := lookup(k); ok {
				return v
			}
		}
		return ""
	}

	dbURL, err := resolveDatabaseURL(lookup)
	if err != nil {
		return nil, err
	}

	keyHex := get("KEY_ENCRYPTION_KEY")
	if keyHex == "" {
		return nil, errors.New("KEY_ENCRYPTION_KEY is required")
	}

	publicOrigin, err := NormalizePublicOrigin(get("PUBLIC_ORIGIN"))
	if err != nil {
		return nil, err
	}

	cookieSecure := true
	if raw, ok := lookup("COOKIE_SECURE"); ok && raw == "false" {
		cookieSecure = false
	}

	trustProxy, err := ParseTrustProxy(get("TRUST_PROXY"))
	if err != nil {
		return nil, err
	}

	port := 8083
	if rawPort := get("GO_PORT", "PORT"); rawPort != "" {
		p, err := strconv.Atoi(rawPort)
		if err != nil || p < 1 || p > 65535 {
			return nil, fmt.Errorf("invalid port %q", rawPort)
		}
		port = p
	}

	host := get("HOST")
	if host == "" {
		host = "0.0.0.0"
	}

	s3Bucket := get("S3_BUCKET", "STORAGE_S3_BUCKET")
	storageDriver := strings.ToLower(get("STORAGE_DRIVER"))
	if storageDriver == "" {
		if s3Bucket != "" {
			storageDriver = "s3"
		} else {
			storageDriver = "local"
		}
	}
	if storageDriver != "local" && storageDriver != "s3" {
		return nil, fmt.Errorf("unsupported STORAGE_DRIVER %q", storageDriver)
	}

	localDir := get("LOCAL_STORAGE_DIR", "STORAGE_ROOT")
	if localDir == "" {
		localDir = "data"
	}

	pyURL := get("PY_TOOLS_URL")
	if pyURL == "" {
		pyURL = "http://py-tools:8010"
	}

	allowReg := parseBoolDefault(lookup, "ALLOW_REGISTRATION", true)
	riverEnabled := parseBoolDefault(lookup, "RIVER_WORKERS_ENABLED", true)

	bootstrapUser := get("BOOTSTRAP_ADMIN_USERNAME")
	if bootstrapUser == "" {
		bootstrapUser = "admin"
	}

	cfg := &Config{
		Host:                    host,
		Port:                    port,
		DatabaseURL:             dbURL,
		PGMaxConns:              int32(parseIntDefault(lookup, "PG_MAX_CONNS", 20, 4, 200)),
		PGMinConns:              int32(parseIntDefault(lookup, "PG_MIN_CONNS", 2, 0, 50)),
		PGStatementTimeoutMs:    parseIntDefault(lookup, "PG_STATEMENT_TIMEOUT_MS", 30000, 500, 600000),
		PGLockTimeoutMs:         parseIntDefault(lookup, "PG_LOCK_TIMEOUT_MS", 5000, 100, 120000),
		PGIdleInTxTimeoutMs:     parseIntDefault(lookup, "PG_IDLE_IN_TX_TIMEOUT_MS", 15000, 500, 300000),
		KeyEncryptionKey:        keyHex,
		PublicOrigin:            publicOrigin,
		CookieSecure:            cookieSecure,
		TrustProxy:              trustProxy,
		StorageDriver:           storageDriver,
		LocalStorageDir:         localDir,
		S3Bucket:                s3Bucket,
		S3Endpoint:              get("S3_ENDPOINT", "STORAGE_S3_ENDPOINT"),
		S3Prefix:                get("S3_PREFIX", "STORAGE_S3_PREFIX"),
		S3Region:                firstNonEmpty(get("S3_REGION", "AWS_REGION"), "us-east-1"),
		S3PathStyle:             strings.EqualFold(get("S3_PATH_STYLE", "STORAGE_S3_PATH_STYLE"), "true"),
		S3AccessKeyID:           get("S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"),
		S3SecretAccessKey:       get("S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"),
		PyToolsURL:              pyURL,
		PyToolsUDS:              get("PY_TOOLS_UDS"),
		Brand:                   ResolveBrand(getRaw),
		TeacherInviteCode:       get("TEACHER_INVITE_CODE"),
		AllowRegistration:       allowReg,
		BootstrapAdminUsername:  bootstrapUser,
		BootstrapAdminPassword:  getRaw("BOOTSTRAP_ADMIN_PASSWORD"),
		RiverWorkersEnabled:     riverEnabled,
		RiverDefaultConcurrency: parseIntDefault(lookup, "RIVER_DEFAULT_CONCURRENCY", 3, 1, 64),
		RiverAnchorConcurrency:  parseIntDefault(lookup, "RIVER_ANCHOR_CONCURRENCY", 2, 1, 32),
	}
	if cfg.PGMinConns > cfg.PGMaxConns {
		cfg.PGMinConns = cfg.PGMaxConns
	}
	return cfg, nil
}

// ResolveBrand computes BrandConfig with exact Node APP_BRAND_* precedence and legacy BRAND_* fallback.
func ResolveBrand(getRaw func(keys ...string) string) BrandConfig {
	return BrandConfig{
		Name:     readBrandField(getRaw("APP_BRAND_NAME", "BRAND_NAME"), DefaultBrandConfig.Name, 64),
		Mark:     readBrandField(getRaw("APP_BRAND_MARK", "BRAND_SEAL"), DefaultBrandConfig.Mark, 8),
		Slogan:   readBrandField(getRaw("APP_BRAND_SLOGAN", "BRAND_SLOGAN"), DefaultBrandConfig.Slogan, 120),
		Subtitle: readBrandField(getRaw("APP_BRAND_SUBTITLE", "BRAND_SUBTITLE"), DefaultBrandConfig.Subtitle, 160),
	}
}

func readBrandField(raw, fallback string, maxUTF16 int) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, "\x00", ""))
	if cleaned == "" {
		return fallback
	}
	var b strings.Builder
	units := 0
	for _, r := range cleaned {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		if units+rl > maxUTF16 {
			break
		}
		b.WriteRune(r)
		units += rl
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return fallback
	}
	return out
}

// NormalizePublicOrigin validates PUBLIC_ORIGIN and returns canonical "scheme://host[:port]".
func NormalizePublicOrigin(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("invalid PUBLIC_ORIGIN: %s", trimmed)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("invalid PUBLIC_ORIGIN protocol: %s", trimmed)
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname == "" {
		return "", fmt.Errorf("invalid PUBLIC_ORIGIN: %s", trimmed)
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	host := hostname
	if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	if port != "" {
		host += ":" + port
	}
	return scheme + "://" + host, nil
}

// ParseTrustProxy parses comma-separated IP/CIDR entries matching apps/api/src/context.ts.
func ParseTrustProxy(raw string) ([]netip.Prefix, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "false" || trimmed == "0" {
		return nil, nil
	}
	parts := strings.Split(trimmed, ",")
	out := make([]netip.Prefix, 0, len(parts))
	for _, part := range parts {
		item := strings.TrimSpace(part)
		if item == "" {
			return nil, errors.New("TRUST_PROXY requires explicit proxy IPs or CIDRs")
		}
		if strings.Contains(item, "/") {
			pfx, err := netip.ParsePrefix(item)
			if err != nil || pfx.Bits() < 1 {
				return nil, errors.New("TRUST_PROXY requires explicit proxy IPs or CIDRs")
			}
			if pfx.Addr().Is4In6() && pfx.Bits() >= 96 {
				v4Bits := pfx.Bits() - 96
				if v4Bits < 1 {
					return nil, errors.New("TRUST_PROXY requires explicit proxy IPs or CIDRs")
				}
				pfx = netip.PrefixFrom(pfx.Addr().Unmap(), v4Bits)
			}
			out = append(out, pfx.Masked())
		} else {
			addr, err := netip.ParseAddr(item)
			if err != nil {
				return nil, errors.New("TRUST_PROXY requires explicit proxy IPs or CIDRs")
			}
			addr = addr.Unmap()
			out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	return out, nil
}

func resolveDatabaseURL(lookup LookupFunc) (string, error) {
	if raw, ok := lookup("DATABASE_URL"); ok && strings.TrimSpace(raw) != "" {
		return strings.TrimSpace(raw), nil
	}
	host, _ := lookup("PGHOST")
	user, _ := lookup("PGUSER")
	dbName, _ := lookup("PGDATABASE")
	host = strings.TrimSpace(host)
	user = strings.TrimSpace(user)
	dbName = strings.TrimSpace(dbName)
	if host == "" || user == "" || dbName == "" {
		return "", errors.New("set DATABASE_URL or PGHOST/PGUSER/PGDATABASE")
	}
	port, _ := lookup("PGPORT")
	port = strings.TrimSpace(port)
	if port == "" {
		port = "5432"
	}
	pass, _ := lookup("PGPASSWORD")
	u := &url.URL{
		Scheme: "postgres",
		Host:   host + ":" + port,
		Path:   "/" + dbName,
	}
	if pass != "" {
		u.User = url.UserPassword(user, pass)
	} else {
		u.User = url.User(user)
	}
	return u.String(), nil
}

func parseBoolDefault(lookup LookupFunc, key string, fallback bool) bool {
	raw, ok := lookup(key)
	if !ok || strings.TrimSpace(raw) == "" {
		return fallback
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func parseIntDefault(lookup LookupFunc, key string, fallback, minVal, maxVal int) int {
	raw, ok := lookup(key)
	if !ok || strings.TrimSpace(raw) == "" {
		return fallback
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < minVal || n > maxVal {
		return fallback
	}
	return n
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
