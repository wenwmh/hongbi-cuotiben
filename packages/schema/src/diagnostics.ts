export type GradingErrorCategory =
  | 'network_connect'
  | 'timeout'
  | 'auth'
  | 'rate_limit'
  | 'upstream_or_parse';

export interface GradingErrorCategoryMeta {
  category: GradingErrorCategory;
  label: string;
  stage: string;
  hint: string;
  tone: 'wrong' | 'review';
}

export const GRADING_ERROR_CATEGORY_META: Record<GradingErrorCategory, GradingErrorCategoryMeta> = {
  network_connect: {
    category: 'network_connect',
    label: '连接模型接口失败',
    stage: '建立连接 / TLS 握手',
    hint: '未能与模型接口建立安全连接，请求尚未完成。请检查本机网络、代理配置或网关连通性后重试。',
    tone: 'wrong',
  },
  timeout: {
    category: 'timeout',
    label: '请求或批改超时',
    stage: '请求执行 / 等待响应',
    hint: '模型响应或批改执行超出等待时限。请稍后重试，或适当减少单次提交页数。',
    tone: 'review',
  },
  auth: {
    category: 'auth',
    label: '鉴权或权限失败',
    stage: '接口鉴权',
    hint: '模型接口拒绝了当前凭据或权限。请前往设置页检查 API Key、权限与账户状态。',
    tone: 'wrong',
  },
  rate_limit: {
    category: 'rate_limit',
    label: '限流或额度不足',
    stage: '限流与配额检查',
    hint: '上游接口触发速率限制或账户额度不足。请稍后重试，或检查对应模型账户配额。',
    tone: 'review',
  },
  upstream_or_parse: {
    category: 'upstream_or_parse',
    label: '模型服务或解析异常',
    stage: '模型响应 / 结果解析',
    hint: '上游模型服务返回异常或输出未通过结构化校验。可展开脱敏详情排查后重试。',
    tone: 'wrong',
  },
};

export interface GradingErrorDiagnostic {
  category: GradingErrorCategory;
  label: string;
  stage: string;
  hint: string;
  tone: 'wrong' | 'review';
  statusCode?: number;
  summary: string;
  detail: string;
  copyText: string;
}

export interface ClassifyGradingErrorOptions {
  status?: number;
  secretKey?: string;
  submissionLabel?: string;
}

const MAX_DIAGNOSTIC_DETAIL_CHARS = 4000;
const MAX_DIAGNOSTIC_SUMMARY_CHARS = 120;

/**
 * 统一凭据脱敏：剥离显式密钥、Authorization/Bearer/Basic 凭据、常见 API Key 前缀、
 * URL userinfo 与 query 敏感参数、以及 JSON 凭据字段，同时保留错误码与阶段排查信息。
 */
export function sanitizeDiagnosticText(raw: string | null | undefined, secretKey?: string): string {
  let text = (raw ?? '').replace(/\u0000/g, '').trim();
  if (!text) return '';

  if (secretKey) {
    const trimmedKey = secretKey.trim();
    if (trimmedKey) {
      for (const needle of [trimmedKey, encodeURIComponent(trimmedKey)]) {
        if (needle) text = text.split(needle).join('[REDACTED]');
      }
      if (trimmedKey.length >= 6) {
        const half = Math.max(4, Math.floor(trimmedKey.length / 2));
        text = text.split(trimmedKey.slice(0, half)).join('[REDACTED]');
        text = text.split(trimmedKey.slice(-half)).join('[REDACTED]');
      }
    }
  }

  text = text
    // URL userinfo: https://user:pass@host -> https://[REDACTED]@host
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    // URL query sensitive parameters (must run before generic key=value rule so '&nextParam=...' stays intact)
    .replace(
      /([?&](?:key|api_key|apikey|token|access_token|auth|secret|signature|sig|x-api-key|x-goog-api-key)=)[^&\s"'#]+/gi,
      '$1[REDACTED]',
    )
    // JSON credential fields
    .replace(
      /("(?:api[_-]?key|authorization|x-api-key|x-goog-api-key|access[_-]?token|token|secret|password)"\s*:\s*")[^"]+(")/gi,
      '$1[REDACTED]$2',
    )
    // Bearer / Basic credentials
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]')
    // Header/key-value style credentials (Authorization: ..., x-api-key=..., x-goog-api-key: ...)
    .replace(
      /(\b(?:authorization|x-api-key|x-goog-api-key|api[-_]?key|access[-_]?token)\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[REDACTED\]|\[REDACTED\])(?:(?:Bearer|Basic)\s+)?[^\s,;'"`&#}\]]+/gi,
      '$1[REDACTED]',
    )
    // Known API key formats (OpenAI sk-/sk-proj-, Anthropic sk-ant-, Google AIza..., HuggingFace, Groq, etc.)
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{4,}\b/gi, '[REDACTED]')
    .replace(/\b(?:sk|rk|pk|gsk|xai|ant|hf|nvapi|ghp|gho|glpat)_[A-Za-z0-9_-]{4,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{8,}\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();

  if (text.length > MAX_DIAGNOSTIC_DETAIL_CHARS) {
    return text.slice(0, MAX_DIAGNOSTIC_DETAIL_CHARS) + '…';
  }
  return text;
}

/** 从错误文本或显式字段提取 HTTP 状态码（优先采用显式 4xx/5xx 状态码） */
export function extractHttpStatusCode(raw: string | null | undefined, knownStatus?: number): number | undefined {
  if (typeof knownStatus === 'number' && Number.isInteger(knownStatus) && knownStatus >= 400 && knownStatus <= 599) {
    return knownStatus;
  }
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  const match = text.match(
    /\b(?:HTTP|status(?:\s*code)?)\s*[:=]?\s*([45]\d{2})\b|\bAPI\s+error\s*\(([45]\d{2})\)|(?:^|模型接口返回错误[：:]\s*)([45]\d{2})(?=[\s:,)）]|$)/i,
  );
  if (!match) return undefined;
  const code = Number(match[1] ?? match[2] ?? match[3]);
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
}

const AUTH_PATTERN =
  /鉴权失败|权限不足|无权访问|api\s*key\s*(?:无效|错误|失效|缺失)|invalid[_\s-]?api[_\s-]?key|incorrect\s+api\s+key|authentication[_\s-]?error|permission[_\s-]?error|unauthorized|forbidden|api\s*key\s*not\s*valid|missing\s+\w*\s*api\s*key/i;

const RATE_LIMIT_PATTERN =
  /限流|频率限制|请求过于频繁|额度不足|配额不足|余额不足|rate[\s_-]?limit|too\s+many\s+requests|insufficient[_\s-]?quota|quota\s+exceeded|out\s+of\s+budget|usage\s+limit|resource[_\s-]?exhausted|GoUsageLimitError|FreeUsageLimitError|billing/i;

const EXPLICIT_CONNECT_PATTERN =
  /before\s+secure\s+tls\s+connection\s+was\s+established|连接模型接口失败|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEHOSTUNREACH\b|\bENETUNREACH\b|\bERR_TLS_[A-Z0-9_]+\b|\bERR_SSL_[A-Z0-9_]+\b|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|tls\s+handshake|ssl\s+handshake|getaddrinfo|connection\s+refused|unable\s+to\s+connect|禁止访问内网|禁止访问非公网|无效的模型地址|模型地址协议或格式不安全|模型地址域名解析失败/i;

const TIMEOUT_PATTERN =
  /超时|\bETIMEDOUT\b|\bUND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT\b|\bTimeoutError\b|aborted\s+due\s+to\s+timeout|timed?\s*out|\btimeout\b|\bAbortError\b/i;

const GENERAL_NETWORK_PATTERN =
  /\bECONNRESET\b|\bEPIPE\b|socket\s+hang\s+up|socket\s+disconnected|socket\s+connection\s+was\s+closed|network\s+error|connection\s+error|fetch\s+failed|other\s+side\s+closed|reset\s+before\s+headers|upstream\s+connect/i;

function resolveCategory(text: string, statusCode?: number): GradingErrorCategory {
  if (statusCode === 401 || statusCode === 403) return 'auth';
  if (statusCode === 429) return 'rate_limit';
  if (statusCode === 408 || statusCode === 504) return 'timeout';

  if (AUTH_PATTERN.test(text)) return 'auth';
  if (RATE_LIMIT_PATTERN.test(text)) return 'rate_limit';

  // 先识别明确的 TLS/DNS/建连拒绝错误（如 Issue #3 的 TLS 握手前断开），再识别超时，最后识别通用连接断开
  if (EXPLICIT_CONNECT_PATTERN.test(text)) return 'network_connect';
  if (TIMEOUT_PATTERN.test(text)) return 'timeout';
  if (!statusCode && GENERAL_NETWORK_PATTERN.test(text)) return 'network_connect';

  return 'upstream_or_parse';
}

function buildCompactSummary(detail: string, meta: GradingErrorCategoryMeta): string {
  if (!detail) return meta.hint;
  if (detail.length <= MAX_DIAGNOSTIC_SUMMARY_CHARS) return detail;
  return detail.slice(0, MAX_DIAGNOSTIC_SUMMARY_CHARS) + '…';
}

export function formatGradingErrorCopyText(
  diagnostic: Pick<GradingErrorDiagnostic, 'label' | 'stage' | 'statusCode' | 'detail'>,
  submissionLabel?: string,
): string {
  const lines = [
    ...(submissionLabel ? [`答卷：${submissionLabel}`] : []),
    `错误分类：${diagnostic.label}`,
    `失败阶段：${diagnostic.stage}`,
    ...(diagnostic.statusCode ? [`HTTP 状态码：${diagnostic.statusCode}`] : []),
    `脱敏详情：${diagnostic.detail || '无底层错误详情'}`,
  ];
  return lines.join('\n');
}

/**
 * 前后端一致的批改失败诊断归类与脱敏：
 * 无需新增数据库字段，直接对历史或最新 `submission.error` 输出结构化分类、脱敏完整详情与可复制诊断文本。
 */
export function classifyGradingError(
  raw: string | null | undefined,
  options?: ClassifyGradingErrorOptions,
): GradingErrorDiagnostic {
  const sanitized = sanitizeDiagnosticText(raw, options?.secretKey);
  const statusCode = extractHttpStatusCode(sanitized, options?.status);
  const category = resolveCategory(sanitized, statusCode);
  const meta = GRADING_ERROR_CATEGORY_META[category];
  const detail = sanitized || meta.hint;
  const summary = buildCompactSummary(sanitized, meta);
  const copyText = formatGradingErrorCopyText(
    { label: meta.label, stage: meta.stage, statusCode, detail },
    options?.submissionLabel,
  );
  return {
    category,
    label: meta.label,
    stage: meta.stage,
    hint: meta.hint,
    tone: meta.tone,
    ...(statusCode !== undefined ? { statusCode } : {}),
    summary,
    detail,
    copyText,
  };
}
