#!/usr/bin/env node
/*
 * 红笔错题本 · 服务端
 * 零依赖：只需要 Node.js 18 或更高版本。
 *
 * 环境变量（都可不填）：
 *   PORT           监听端口，默认 3000
 *   HOST           监听地址，默认 0.0.0.0（局域网可访问）
 *   DATA_DIR       数据目录，默认 ./data
 *   SECRET_KEY     用来加密 API Key 的主密钥；不填则自动生成并保存在 data/.secret
 *   COOKIE_SECURE  设为 1 时登录 Cookie 只走 HTTPS（云端部署并配好 HTTPS 后开启）
 *   TRUST_PROXY    设为 1 时信任反向代理的 X-Forwarded-* 头（Nginx/Caddy 后面时开启）
 *   AI_TIMEOUT_MS  单次 AI 请求超时，默认 300000（5 分钟）
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const net = require("net");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const PUB = path.join(__dirname, "public");
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1";
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const AI_TIMEOUT = Number(process.env.AI_TIMEOUT_MS) || 300000;
const SESSION_DAYS = 30;

if (typeof fetch !== "function") {
  console.error("需要 Node.js 18 或更高版本，当前是 " + process.version);
  process.exit(1);
}
fs.mkdirSync(path.join(DATA, "images"), { recursive: true });
fs.mkdirSync(path.join(DATA, "vendor"), { recursive: true });

/* ---------------- 加密 ---------------- */
let MASTER;
if (process.env.SECRET_KEY) {
  MASTER = crypto.createHash("sha256").update(process.env.SECRET_KEY).digest();
} else {
  const kf = path.join(DATA, ".secret");
  if (!fs.existsSync(kf)) fs.writeFileSync(kf, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  MASTER = Buffer.from(fs.readFileSync(kf, "utf8").trim(), "hex");
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", MASTER, iv);
  const d = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), d].map((b) => b.toString("base64")).join(".");
}
function decrypt(s) {
  const [iv, tag, d] = String(s).split(".").map((x) => Buffer.from(x, "base64"));
  const c = crypto.createDecipheriv("aes-256-gcm", MASTER, iv);
  c.setAuthTag(tag);
  return Buffer.concat([c.update(d), c.final()]).toString("utf8");
}
function hashPassword(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pw), salt, 64).toString("hex");
  return { salt, hash };
}
function checkPassword(pw, user) {
  const { hash } = hashPassword(pw, user.salt);
  const a = Buffer.from(hash, "hex"), b = Buffer.from(user.pass_hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DUMMY_SALT = crypto.randomBytes(16).toString("hex");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const newId = (p) => p + Date.now().toString(36) + crypto.randomBytes(4).toString("hex");

/* ---------------- 数据存储（JSON 文件，原子写入） ---------------- */
const DBFILE = path.join(DATA, "db.json");
let db = { settings: { allowRegister: true }, users: [], sessions: {}, providers: [], mistakes: [], batches: [], images: {}, usage: {}, classes: [], assignments: [], submissions: [], book_collections: [], exam_templates: [] };
if (fs.existsSync(DBFILE)) {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(DBFILE, "utf8"))); }
  catch (e) { console.error("数据文件损坏：" + DBFILE + "，请从 db.json.bak 恢复"); process.exit(1); }
}
let saveTimer = null;
function save() { if (!saveTimer) saveTimer = setTimeout(flush, 250); }
/* Windows 上杀毒软件、系统索引、OneDrive 等网盘同步会短暂锁住刚写的文件，写入或改名会报 EPERM / EBUSY。
   这里先原地重试几次；还不行就记一条警告、过一会儿再存，绝不能因为保存失败让整个程序退出。 */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withRetry(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); }
    catch (e) { if (i >= 5 || !LOCKED.has(e.code)) throw e; sleepSync(50 * (i + 1)); }
  }
}
let saveFailures = 0;
function flush() {
  saveTimer = null;
  const tmp = DBFILE + ".tmp";
  try {
    withRetry(() => fs.writeFileSync(tmp, JSON.stringify(db)));
    withRetry(() => fs.renameSync(tmp, DBFILE));
    if (saveFailures) console.log("数据已重新保存成功。");
    saveFailures = 0;
    return true;
  } catch (e) {
    saveFailures++;
    console.warn(`保存数据失败（${e.code || e.message}），${saveFailures >= 3 ? "请检查杀毒软件或网盘同步是否锁住了 data 文件夹，" : ""}稍后自动重试。`);
    if (!saveTimer) saveTimer = setTimeout(flush, Math.min(30000, 1000 * saveFailures));
    return false;
  }
}
// 每天备份一次：按备份文件的时间判断，服务经常重启也不会漏掉
function backupIfDue() {
  try {
    if (!fs.existsSync(DBFILE)) return;
    const bak = DBFILE + ".bak";
    if (fs.existsSync(bak) && Date.now() - fs.statSync(bak).mtimeMs < 24 * 3600 * 1000) return;
    fs.copyFileSync(DBFILE, bak);
  } catch (e) { console.warn("备份失败：", e.message); }
}
backupIfDue();
setInterval(backupIfDue, 3600 * 1000).unref();
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { if (saveTimer) { clearTimeout(saveTimer); flush(); } process.exit(0); });
// 清理过期会话
setInterval(() => { const now = Date.now(); let n = 0; for (const k in db.sessions) if (db.sessions[k].expires < now) { delete db.sessions[k]; n++; } if (n) save(); }, 3600 * 1000).unref();

/* ---------------- HTTP 工具 ---------------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function send(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, "内容太大")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(new HttpError(400, "请求格式不对")); }
    });
    req.on("error", reject);
  });
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || "").split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function isHttps(req) { return COOKIE_SECURE || (TRUST_PROXY && String(req.headers["x-forwarded-proto"] || "").startsWith("https")); }
function clientIp(req) { return (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || ""; }
function sessionCookie(req, token, maxAge) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (isHttps(req) ? "; Secure" : "");
}
function currentUser(req) {
  const t = parseCookies(req).sid; if (!t) return null;
  const s = db.sessions[sha(t)]; if (!s || s.expires < Date.now()) return null;
  return db.users.find((u) => u.id === s.user_id && !u.disabled) || null;
}
function requireUser(req) { const u = currentUser(req); if (!u) throw new HttpError(401, "请先登录"); return u; }
function requireAdmin(req) { const u = requireUser(req); if (!u.is_admin) throw new HttpError(403, "只有管理员可以操作"); return u; }
function publicUser(u) {
  const out = { id: u.id, username: u.username, is_admin: !!u.is_admin, role: u.role === "student" ? "student" : "teacher", prefs: u.prefs || {} };
  if (u.role === "student") out.classes = (u.class_ids || []).map((id) => db.classes.find((c) => c.id === id)).filter(Boolean).map((c) => ({ id: c.id, name: c.name }));
  return out;
}
/* 学生只能用学生端：AI 接口、设置这些老师的东西一律不让碰 */
function requireTeacher(req) { const u = requireUser(req); if (u.role === "student") throw new HttpError(403, "学生账号不能使用这个功能"); return u; }
function requireStudent(req) { const u = requireUser(req); if (u.role !== "student") throw new HttpError(403, "这是学生端，请用学生账号登录"); return u; }
function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[sha(token)] = { user_id: user.id, expires: Date.now() + SESSION_DAYS * 86400000 };
  save();
  return sessionCookie(req, token, SESSION_DAYS * 86400);
}

// 简单的登录频率限制
const attempts = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now(); const a = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= max) throw new HttpError(429, "尝试次数太多，请稍后再试");
  a.push(now); attempts.set(key, a);
}
// 定期清掉过期的计数，免得内存一直涨（窗口最长 1 小时）
setInterval(() => { const now = Date.now(); for (const [k, a] of attempts) if (!a.length || now - a[a.length - 1] > 3600000) attempts.delete(k); }, 600000).unref();

/* ---------------- AI 接口 ---------------- */
function isPrivateHost(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
  return false;
}
function normalizeBase(raw) {
  let s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) throw new HttpError(400, "请填写接口地址");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u; try { u = new URL(s); } catch (e) { throw new HttpError(400, "接口地址格式不对"); }
  return u.toString().replace(/\/+$/, "");
}
function checkBaseAllowed(base, user) {
  const u = new URL(base);
  if (user.is_admin) return;
  if (u.protocol !== "https:") throw new HttpError(400, "接口地址需要以 https:// 开头（http 地址只有管理员可以添加）");
  if (isPrivateHost(u.hostname)) throw new HttpError(400, "不能使用内网或本机地址（只有管理员可以添加）");
}
function endpointUrl(p) {
  const base = p.base_url;
  if (p.type === "anthropic") {
    if (/\/messages$/.test(base)) return base;
    return base.replace(/\/v1$/, "") + "/v1/messages";
  }
  if (/\/chat\/completions$/.test(base)) return base;
  const u = new URL(base);
  return (u.pathname === "/" || u.pathname === "" ? base + "/v1" : base) + "/chat/completions";
}
function dataUrlParts(d) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(d || ""));
  if (!m) throw new HttpError(400, "图片格式不对");
  return { media: m[1], data: m[2] };
}
function friendlyAiError(status, msg) {
  const m = String(msg || "").slice(0, 300);
  if (status === 401 || status === 403) return "API Key 无效或没有权限" + (m ? "：" + m : "");
  if (status === 404) return "接口地址或模型名称不对" + (m ? "：" + m : "");
  if (status === 429) return "请求太频繁或额度不足" + (m ? "：" + m : "");
  if (status === 413) return "图片太大或太多，请减少后重试";
  if (status >= 500) return "AI 服务暂时出错（" + status + "），请稍后重试";
  return "AI 接口返回错误（" + status + "）" + (m ? "：" + m : "");
}
/* callAI 和 streamAI 共用的几段：取错误信息、取正文、把 fetch 失败换成好懂的提示 */
function aiErrorMessage(j) {
  return j && (j.error && (j.error.message || j.error.msg || (typeof j.error === "string" ? j.error : "")) || j.message || j.msg);
}
// 保留服务商的明确限流状态，供前端减少后续并发；不在这里重试。
function upstreamError(status, j, fallback) {
  const e = j && j.error;
  const limited = status === 429 || [e && e.status, e && e.status_code, e && e.code].some(v => Number(v) === 429) ||
    [e && e.type, e && e.code].some(v => ["rate_limit_exceeded", "rate_limit_error", "too_many_requests"].includes(v));
  return new HttpError(limited ? 429 : 502, friendlyAiError(limited ? 429 : status, aiErrorMessage(j) || fallback));
}
const stripThink = (t) => t.replace(/<think>[\s\S]*?<\/think>/gi, "");
function responseText(p, j) {
  if (!j) return "";
  if (p.type === "anthropic") return (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : x.text || "")).join("") : String(c || "");
}
function fetchFailure(ctl, e) {
  if (ctl.signal.aborted && ctl.signal.reason?.message === "deadline") return new HttpError(504, "AI 本次批改超过等待时限");
  if (ctl.signal.aborted && String(ctl.signal.reason && ctl.signal.reason.message) === "timeout") return new HttpError(504, "AI 接口超时没有响应");
  if (ctl.signal.aborted) return new HttpError(499, "已取消");
  const c = e && (e.cause && e.cause.code || e.code || e.cause && e.cause.message);
  if (/^(?:ERR_HTTP2_|UND_ERR_(?:INFO|SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|CLOSED)$)/.test(c || "")) return new HttpError(502, "AI 接口连接中断（" + c + "），本次未完成；请稍后手动重试失败题。");
  return new HttpError(502, "连不上 AI 接口（" + (c || "网络错误") + "），请检查接口地址和网络");
}
const htmlPageError = (p, status) => new HttpError(502, `接口地址不对：「${p.base_url}」返回的是一个网页（状态 ${status}），不是 AI 接口。请填服务商文档里写的 API 地址，不要填控制台或官网的网址。`);
const sendThink = (st, send) => { if (st.thinkN - st.lastThinkSent > 200) { st.lastThinkSent = st.thinkN; send({ t: "think", n: st.thinkN }); } };
/* 思考强度：0 关闭 / 1 低 / 2 中 / 3 高 / 4 极高。各家服务商的参数不一样，这里统一换算。
   p.effort 为 undefined 时用默认（能关就关，最快）；为 null 时什么参数都不发（出错后的退路）。 */
function thinkKind(p) {
  if (p.type === "anthropic") return "claude";
  let host = ""; try { host = new URL(p.base_url).hostname; } catch (e) {}
  if (/dashscope|aliyuncs|siliconflow/.test(host)) return "budget";
  if (/volces\.com|bigmodel\.cn|volcengine/.test(host)) return "toggle";
  if (/(^|\.)deepseek\.com$/.test(host)) return "deepseek";
  if (/(^|\.)openai\.com$/.test(host)) return "effort";
  if (/openrouter\.ai$/.test(host)) return "openrouter";
  return "none";
}
const BUDGET = [0, 1024, 4096, 12000, 32000];
const CLAUDE_BUDGET = [0, 2048, 6000, 16000, 32000];
const EFFORT = ["minimal", "low", "medium", "high", "high"];
// DeepSeek 默认开着思考，只有 low / high / max 三档
const DS_EFFORT = [null, "low", "high", "high", "max"];
function effortLevel(p) {
  if (p.effort === null) return null;
  const n = Number(p.effort);
  if (Number.isInteger(n) && n >= 0 && n <= 4) return n;
  return 0;
}
function thinkParams(p) {
  const lv = effortLevel(p); if (lv === null) return {};
  switch (thinkKind(p)) {
    case "budget": return lv === 0 ? { enable_thinking: false } : { enable_thinking: true, thinking_budget: BUDGET[lv] };
    case "toggle": return { thinking: { type: lv === 0 ? "disabled" : "enabled" } };
    case "deepseek": return lv === 0 ? { thinking: { type: "disabled" } } : { thinking: { type: "enabled" }, reasoning_effort: DS_EFFORT[lv] };
    case "effort": return p.effort === undefined ? {} : { reasoning_effort: EFFORT[lv] };
    case "openrouter": return p.effort === undefined ? {} : (lv === 0 ? { reasoning: { enabled: false } } : { reasoning: { effort: EFFORT[lv] } });
    case "claude": return lv === 0 || p.effort === undefined ? {} : { thinking: { type: "enabled", budget_tokens: CLAUDE_BUDGET[lv] } };
    default: return {};
  }
}
// DeepSeek 默认开启思考；拒绝关闭参数时应报错，不能删掉参数后悄悄恢复高思考。
const isThinkParamError = (p, raw) => !(thinkKind(p) === "deepseek" && effortLevel(p) === 0) && effortLevel(p) !== null && Object.keys(thinkParams(p)).length > 0 && /think|reason|effort|budget/i.test(raw);
// 每次请求独立覆盖，不更改账号保存的接口配置。
function requestProvider(p, b) {
  const out = Object.assign({}, p);
  if (b.effort !== undefined) {
    if (!Number.isInteger(b.effort) || b.effort < 0 || b.effort > 4) throw new HttpError(400, "思考强度须为 0 至 4 的整数");
    out.effort = b.effort;
  }
  if (b.max_tokens !== undefined) {
    if (!Number.isInteger(b.max_tokens) || b.max_tokens < 128 || b.max_tokens > 32768) throw new HttpError(400, "本次最大输出长度须为 128 至 32768 的整数");
    out.max_tokens = b.max_tokens;
  }
  if (b.deadline_ms !== undefined) {
    if (!Number.isInteger(b.deadline_ms) || b.deadline_ms < 1000 || b.deadline_ms > 300000) throw new HttpError(400, "本次请求时限须为 1000 至 300000 毫秒");
    out.deadline_ms = b.deadline_ms;
  }
  return out;
}
const outputLimited = (j) => !!(j && ((j.choices || []).some(c => c.finish_reason === "length") || j.stop_reason === "max_tokens"));
const outputLimitError = "本次输出达到长度上限，结果可能不完整，请重试失败页或手动补题。";
function buildAIRequest(p, prompt, images, stream) {
  const key = decrypt(p.api_key_enc);
  const url = endpointUrl(p);
  let headers, body;
  if (p.type === "anthropic") {
    const content = images.map((d) => { const x = dataUrlParts(d); return { type: "image", source: { type: "base64", media_type: x.media, data: x.data } }; });
    content.push({ type: "text", text: prompt });
    headers = { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" };
    body = Object.assign({ model: p.model, max_tokens: p.max_tokens || 8192, messages: [{ role: "user", content }] }, thinkParams(p));
    if (body.thinking) body.max_tokens = Math.max(body.max_tokens, body.thinking.budget_tokens + 8192);
  } else {
    images.forEach(dataUrlParts);
    const content = images.length ? [{ type: "text", text: prompt }, ...images.map((d) => ({ type: "image_url", image_url: { url: d } }))] : prompt;
    headers = { "content-type": "application/json", authorization: "Bearer " + key };
    body = Object.assign({ model: p.model, messages: [{ role: "user", content }], temperature: 0.2 }, thinkParams(p));
    if (p.max_tokens) body.max_tokens = p.max_tokens;
  }
  if (stream) body.stream = true;
  return { url, headers, body };
}
async function callAI(p, prompt, images, signal, onUsage) {
  const { url, headers, body } = buildAIRequest(p, prompt, images, false);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), AI_TIMEOUT);
  const onAbort = () => ctl.abort(new Error("client"));
  if (signal) signal.addEventListener("abort", onAbort);
  let r;
  try {
    r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctl.signal, redirect: "error" });
  } catch (e) {
    throw fetchFailure(ctl, e);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
  const raw = await r.text();
  let j = null; try { j = JSON.parse(raw); } catch (e) {}
  if ((!r.ok || !j) && /^\s*</.test(raw)) throw htmlPageError(p, r.status);
  if (!r.ok) {
    if (r.status === 400 && isThinkParamError(p, raw)) {
      return callAI(Object.assign({}, p, { effort: null }), prompt, images, signal, onUsage);
    }
    throw upstreamError(r.status, j, raw.slice(0, 200));
  }
  if (!j) throw new HttpError(502, "AI 接口返回的内容无法解析，请检查接口地址是否正确");
  if (j.usage && onUsage) onUsage(j.usage);
  if (outputLimited(j)) throw new HttpError(502, outputLimitError);
  const text = stripThink(responseText(p, j)).trim();
  if (!text) throw new HttpError(502, "AI 没有返回内容，请换个模型或减少内容后重试");
  return text;
}
/* 流式调用：边生成边把文字转发给网页（NDJSON：每行一个 {t:"text"|"think"|"usage"|"done"|"error"}）
   返回 true 表示正常生成完；false 表示中途出错（错误已经发给网页了） */
async function streamAI(p, prompt, images, res, signal, deadlineAt = p.deadline_ms ? Date.now() + p.deadline_ms : null) {
  if (signal && signal.aborted) throw new HttpError(499, "已取消");
  const { url, headers, body } = buildAIRequest(p, prompt, images, true);
  const ctl = new AbortController();
  let idle = setTimeout(() => ctl.abort(new Error("timeout")), AI_TIMEOUT);
  // The whole request has an independent deadline, including responses that keep sending reasoning.
  const deadline = deadlineAt === null ? null : setTimeout(() => ctl.abort(new Error("deadline")), Math.max(0, deadlineAt - Date.now()));
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(new Error("timeout")), 120000); };
  const onAbort = () => ctl.abort(new Error("client"));
  if (signal) signal.addEventListener("abort", onAbort);
  const cleanup = () => { clearTimeout(idle); clearTimeout(deadline); if (signal) signal.removeEventListener("abort", onAbort); };
  let r;
  try {
    r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctl.signal, redirect: "error" });
  } catch (e) {
    cleanup();
    throw fetchFailure(ctl, e);
  }
  const ndjson = { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" };
  const ctype = String(r.headers.get("content-type") || "");
  if (!r.ok || (!ctype.includes("event-stream") && !ctype.includes("ndjson") && !ctype.includes("text/plain"))) {
    let raw;
    try { raw = await r.text(); }
    catch (e) { throw fetchFailure(ctl, e); }
    finally { cleanup(); }
    let j = null; try { j = JSON.parse(raw); } catch (e) {}
    if (r.status === 400 && isThinkParamError(p, raw)) {
      return streamAI(Object.assign({}, p, { effort: null }), prompt, images, res, signal, deadlineAt);
    }
    if (/^\s*</.test(raw)) throw htmlPageError(p, r.status);
    if (!r.ok) throw upstreamError(r.status, j, raw.slice(0, 200));
    // 服务商不支持流式、直接返回了完整结果
    const text = stripThink(responseText(p, j));
    if (!text) throw new HttpError(502, "AI 接口返回的内容无法解析，请检查接口地址是否正确");
    res.writeHead(200, ndjson);
    if (j.usage) res.write(JSON.stringify({ t: "usage", usage: j.usage }) + "\n");
    if (outputLimited(j)) { res.end(JSON.stringify({ t: "error", message: outputLimitError }) + "\n"); return false; }
    res.write(JSON.stringify({ t: "text", d: text }) + "\n");
    res.end(JSON.stringify({ t: "done" }) + "\n");
    return true;
  }
  res.writeHead(200, ndjson);
  const send = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
  const st = { thinkN: 0, lastThinkSent: 0 };
  let buf = "", inThink = false, total = 0, carry = "", limited = false;
  // 标签可能被拆在两段里（如 "<thi" + "nk>"），末尾像半个标签的部分先留着，等下一段再判断
  const partialTag = (s, tag) => { for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n; return 0; };
  const emitText = (t, final) => {
    // 去掉 <think>…</think> 里的思考过程（一些模型会把思考写在正文里）
    t = carry + t; carry = "";
    if (!final) { const n = partialTag(t, inThink ? "</think>" : "<think>"); if (n) { carry = t.slice(-n); t = t.slice(0, -n); } }
    let out = "";
    while (t) {
      if (inThink) { const i = t.indexOf("</think>"); if (i < 0) { st.thinkN += t.length; t = ""; } else { st.thinkN += i; t = t.slice(i + 8); inThink = false; } }
      else { const i = t.indexOf("<think>"); if (i < 0) { out += t; t = ""; } else { out += t.slice(0, i); t = t.slice(i + 7); inThink = true; } }
    }
    if (out) { total += out.length; send({ t: "text", d: out }); }
    sendThink(st, send);
  };
  try {
    const reader = r.body.getReader(); const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim(); if (!data || data === "[DONE]") continue;
        let j; try { j = JSON.parse(data); } catch (e) { continue; }
        if (j.error) throw upstreamError(Number(j.error.code) || 500, j, JSON.stringify(j.error));
        // 最后的用量块可能没有正文；必须先于 delta / choices 的检查转发。
        const usage = j.usage || (j.message && j.message.usage);
        if (usage) send({ t: "usage", usage });
        limited = limited || outputLimited(j) || (j.delta && j.delta.stop_reason === "max_tokens");
        if (p.type === "anthropic") {
          if (j.type === "content_block_delta" && j.delta) {
            if (j.delta.type === "text_delta") emitText(j.delta.text || "");
            else if (j.delta.type === "thinking_delta") { st.thinkN += (j.delta.thinking || "").length; sendThink(st, send); }
          }
        } else {
          const d = j.choices && j.choices[0] && j.choices[0].delta;
          if (!d) continue;
          const rc = d.reasoning_content || d.reasoning || "";
          if (rc) { st.thinkN += rc.length; sendThink(st, send); }
          if (typeof d.content === "string" && d.content) emitText(d.content);
          else if (Array.isArray(d.content)) emitText(d.content.map((x) => x.text || "").join(""));
        }
      }
    }
    if (carry) emitText("", true);
    if (limited) { send({ t: "error", message: outputLimitError }); return false; }
    if (!total) { send({ t: "error", message: "AI 没有返回内容，请换个模型或减少内容后重试" }); return false; }
    send({ t: "done" });
    return true;
  } catch (e) {
    if (ctl.signal.aborted && String(ctl.signal.reason && ctl.signal.reason.message) === "client") { res.destroy(); return false; }
    const failure = e instanceof HttpError ? e : fetchFailure(ctl, e);
    send({ t: "error", message: failure.message, status: failure.status });
    return false;
  } finally {
    cleanup();
    if (!res.writableEnded) res.end();
  }
}
function providerVisibleTo(p, user) { return p.owner_id === user.id || p.shared; }
function providerOut(p, user) {
  const mine = p.owner_id === user.id;
  const owner = db.users.find((u) => u.id === p.owner_id);
  return {
    id: p.id, name: p.name, type: p.type, model: p.model, vision: !!p.vision, think_kind: thinkKind(p), shared: !!p.shared, mine,
    owner: mine ? "" : (owner ? owner.username : ""),
    base_url: mine ? p.base_url : "", key_hint: mine ? p.key_hint : "", max_tokens: mine ? (p.max_tokens || null) : null,
  };
}
function readProviderInput(b, user, existing) {
  const type = b.type === "anthropic" ? "anthropic" : "openai";
  const name = String(b.name || "").trim().slice(0, 40);
  const model = String(b.model || "").trim().slice(0, 120);
  if (!name) throw new HttpError(400, "请填写名称");
  if (!model) throw new HttpError(400, "请填写模型名称");
  const base_url = normalizeBase(b.base_url);
  checkBaseAllowed(base_url, user);
  const key = String(b.api_key || "").trim();
  if (!key && !existing) throw new HttpError(400, "请填写 API Key");
  const mt = Number(b.max_tokens);
  const out = { name, type, model, base_url, vision: !!b.vision, max_tokens: mt > 0 && mt <= 200000 ? Math.round(mt) : null, shared: !!(b.shared && user.is_admin) };
  if (key) { out.api_key_enc = encrypt(key); out.key_hint = key.length > 8 ? key.slice(0, 3) + "…" + key.slice(-4) : "已填写"; }
  return out;
}
function bumpUsage(user, pid, ok) {
  const u = db.usage[user.id] || (db.usage[user.id] = { calls: 0, errors: 0, last: 0, by: {} });
  u.calls++; if (!ok) u.errors++; u.last = Date.now(); u.by[pid] = (u.by[pid] || 0) + 1; save();
}

/* ---------------- 前端依赖（首次使用时从镜像下载并缓存） ---------------- */
const VENDOR_PKGS = {
  "pdfjs": { pkg: "pdfjs-dist", ver: "3.11.174", allow: /^(build\/pdf(\.worker)?\.min\.js|cmaps\/[\w.-]+|standard_fonts\/[\w.-]+)$/ },
  "pdf-lib": { pkg: "pdf-lib", ver: "1.17.1", allow: /^dist\/pdf-lib\.min\.js$/ },
  "mammoth": { pkg: "mammoth", ver: "1.6.0", allow: /^mammoth\.browser\.min\.js$/ },
  "heic2any": { pkg: "heic2any", ver: "0.0.4", allow: /^dist\/heic2any\.min\.js$/ },
  "katex": { pkg: "katex", ver: "0.16.47", allow: /^dist\/(katex\.min\.(js|css)|fonts\/KaTeX_[\w-]+\.(woff2|woff|ttf))$/ },
};
const vendorInflight = new Map();
function vendorSources(pkg, ver, file) {
  return [
    `https://registry.npmmirror.com/${pkg}/${ver}/files/${file}`,
    `https://cdn.jsdelivr.net/npm/${pkg}@${ver}/${file}`,
    `https://unpkg.com/${pkg}@${ver}/${file}`,
  ];
}
async function getVendor(name, file) {
  const v = VENDOR_PKGS[name];
  if (!v || !v.allow.test(file) || file.includes("..")) throw new HttpError(404, "没有这个文件");
  const local = path.join(DATA, "vendor", name, file);
  // 也允许手动放到 public/vendor 下
  const bundled = path.join(PUB, "vendor", name, file);
  if (fs.existsSync(bundled)) return bundled;
  if (fs.existsSync(local)) return local;
  if (vendorInflight.has(local)) return vendorInflight.get(local);
  const job = (async () => {
    let lastErr;
    for (const url of vendorSources(v.pkg, v.ver, file)) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) { lastErr = new Error(url + " " + r.status); continue; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 50) { lastErr = new Error("文件太小"); continue; }
        fs.mkdirSync(path.dirname(local), { recursive: true });
        fs.writeFileSync(local + ".tmp", buf); fs.renameSync(local + ".tmp", local);
        return local;
      } catch (e) { lastErr = e; }
    }
    console.warn("下载前端依赖失败：", name, file, lastErr && lastErr.message);
    throw new HttpError(502, "下载组件失败，请检查服务器网络");
  })();
  vendorInflight.set(local, job);
  try { return await job; } finally { vendorInflight.delete(local); }
}

/* ---------------- 静态文件 ---------------- */
const MIME = { ".pdf": "application/pdf", ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".bcmap": "application/octet-stream", ".pfb": "application/octet-stream", ".ttf": "font/ttf", ".woff2": "font/woff2", ".woff": "font/woff" };
function sendFile(res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Content-Length": st.size, "Cache-Control": cache || "no-cache", "X-Content-Type-Options": "nosniff" });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------------- 路由 ---------------- */
const MAX_JSON = 2 * 1024 * 1024;
const MAX_AI = 60 * 1024 * 1024;
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp("^" + pattern.replace(/:(\w+)/g, "(?<$1>[\\w-]+)") + "$"), fn });

/* 多路批改共用一条结果流；提交任务立即返回，避免 HTTP/1.1 长连接占满浏览器。 */
const aiChannels = new Map();
const maxExamRequests = 40;
function closeAIChannel(c) {
  if (c.closed) return;
  c.closed = true; aiChannels.delete(c.id); clearInterval(c.heartbeat);
  c.controller.abort(); c.queue.length = 0; c.seen.clear();
  if (c.res && !c.res.writableEnded) c.res.end();
}
function sendAIChannel(c, event) {
  if (c.closed || !c.res || c.res.writableEnded) return;
  if (c.res.destroyed || c.res.writableLength > MAX_AI) { closeAIChannel(c); return; }
  c.res.write(JSON.stringify(event) + "\n");
}
function ownedAIChannel(req, id) {
  const u = requireTeacher(req), c = aiChannels.get(id);
  if (!c || c.closed || c.user.id !== u.id) throw new HttpError(404, "批改连接已关闭，请重新开始未完成题");
  return c;
}
function pumpAIChannel(c) {
  while (!c.closed && c.res && c.active < c.limit && c.queue.length) {
    const index = c.queue.findIndex(job => job.state.active < job.state.limit);
    if (index < 0) break;
    const job = c.queue.splice(index, 1)[0]; c.active++; job.state.active++;
    // 复用现有模型协议解析，用 job 标识分流；收到完整结束信号后才完成该题请求。
    void (async () => {
      let limited = false;
      const output = {
        writableEnded: false, writeHead() {},
        write(chunk) {
          for (const line of String(chunk).split("\n").filter(Boolean)) {
            const event = JSON.parse(line);
            if (event.t === "error" && Number(event.status) === 429 && !limited) {
              limited = true; job.state.limit = Math.max(1, Math.floor(job.state.limit / 2));
            }
            sendAIChannel(c, { ...event, job: job.id });
          }
        },
        end(chunk) { if (chunk) this.write(chunk); this.writableEnded = true; },
        destroy() { this.writableEnded = true; }
      };
      try {
        bumpUsage(c.user, job.provider.id, await streamAI(job.provider, job.prompt, job.images, output, c.controller.signal));
      } catch (e) {
        bumpUsage(c.user, job.provider.id, false);
        output.write(JSON.stringify({ t: "error", status: e.status || 502, message: e instanceof HttpError ? e.message : "AI 接口中断，请手动重试未完成题" }));
      } finally {
        c.active--; job.state.active--; c.bytes -= job.bytes; c.lastUsed = Date.now();
        sendAIChannel(c, { t: "job_end", job: job.id }); pumpAIChannel(c);
      }
    })();
  }
}
setInterval(() => {
  for (const c of aiChannels.values()) if (!c.active && Date.now() - c.lastUsed > 120000) closeAIChannel(c);
}, 30000).unref();
route("POST", "/api/ai/channel", async req => {
  const u = requireTeacher(req), b = await readBody(req, MAX_JSON);
  if (!Number.isInteger(b.limit) || b.limit < 1 || b.limit > maxExamRequests) throw new HttpError(400, "同时批改组数须为1至" + maxExamRequests);
  if ([...aiChannels.values()].filter(c => c.user.id === u.id).length >= 3) throw new HttpError(409, "已有多份试卷正在批改，请先停止其中一份");
  const c = { id: newId("ac"), user: u, limit: b.limit, providers: new Map(), controller: new AbortController(), queue: [], seen: new Set(), active: 0, bytes: 0, lastUsed: Date.now(), closed: false, res: null, heartbeat: null };
  aiChannels.set(c.id, c); return { id: c.id, provider_routing: true };
});
route("GET", "/api/ai/channel/:id/stream", async (req, res, m) => {
  const c = ownedAIChannel(req, m.id);
  if (c.res) throw new HttpError(409, "批改连接不能重复打开");
  c.res = res; c.lastUsed = Date.now();
  res.on("close", () => closeAIChannel(c));
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  sendAIChannel(c, { t: "ready" });
  c.heartbeat = setInterval(() => sendAIChannel(c, { t: "ping" }), 15000); c.heartbeat.unref();
  return null;
});
route("POST", "/api/ai/channel/:id/jobs", async (req, res, m) => {
  const c = ownedAIChannel(req, m.id), b = await readBody(req, MAX_AI);
  if (c.closed || !c.res) throw new HttpError(409, "请先建立批改结果连接");
  if (typeof b.id !== "string" || !/^[\w-]{1,80}$/.test(b.id)) throw new HttpError(400, "任务标识无效");
  if (c.seen.has(b.id)) throw new HttpError(409, "任务已提交，不会重复调用模型");
  if (c.queue.length >= maxExamRequests || c.seen.size >= 1024) throw new HttpError(409, "批改任务过多，请先完成当前任务");
  const p = db.providers.find(x => x.id === String(b.provider_id || "") && providerVisibleTo(x, c.user));
  if (!p) throw new HttpError(400, "请先在「设置」里添加并选择一个 AI 接口");
  const prompt = String(b.prompt || "");
  if (!prompt) throw new HttpError(400, "内容为空");
  if (prompt.length > 300000) throw new HttpError(413, "内容太多，请分批");
  const images = Array.isArray(b.images) ? b.images.slice(0, 20) : [];
  if (images.some(x => typeof x !== "string")) throw new HttpError(400, "图片格式无效");
  if (images.length && !p.vision) throw new HttpError(400, `「${p.name}」没有开启识图，请更换支持图片的模型`);
  const provider = requestProvider(p, b), bytes = prompt.length + images.reduce((n, x) => n + x.length, 0);
  if (c.bytes + bytes > MAX_AI * 4) throw new HttpError(413, "同时处理的图片过大，请降低同时批改组数");
  if (!c.providers.has(p.id)) c.providers.set(p.id, { limit: c.limit, active: 0 });
  c.seen.add(b.id); c.bytes += bytes; c.lastUsed = Date.now();
  c.queue.push({ id: b.id, provider, prompt, images, bytes, state: c.providers.get(p.id) }); pumpAIChannel(c);
  return { ok: true };
});
route("DELETE", "/api/ai/channel/:id", async (req, res, m) => {
  closeAIChannel(ownedAIChannel(req, m.id)); return { ok: true };
});

route("GET", "/api/me", async (req) => {
  const u = currentUser(req);
  return { user: u ? publicUser(u) : null, allowRegister: !!db.settings.allowRegister || !db.users.length, firstUser: !db.users.length };
});
route("POST", "/api/register", async (req, res) => {
  rateLimit("reg:" + clientIp(req), 10, 3600000);
  const b = await readBody(req, MAX_JSON);
  // 带班级码注册的是学生，不受“关闭注册”限制（老师发了班级码就是允许加入）
  const code = String(b.class_code || "").trim().toUpperCase();
  const cls = code ? db.classes.find((c) => c.code === code) : null;
  if (code && !cls) throw new HttpError(400, "班级码不对，请向老师核对");
  if (!cls && db.users.length && !db.settings.allowRegister) throw new HttpError(403, "管理员关闭了注册，请联系管理员开通账号");
  const username = String(b.username || "").trim();
  const password = String(b.password || "");
  if (!/^[\p{L}\p{N}_.@-]{2,32}$/u.test(username)) throw new HttpError(400, "用户名 2–32 个字符，可用中文、字母、数字和 _ . @ -");
  if (password.length < 6) throw new HttpError(400, "密码至少 6 位");
  if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) throw new HttpError(409, "这个用户名已被注册");
  const { salt, hash } = hashPassword(password);
  const user = cls ? { id: newId("u"), username, salt, pass_hash: hash, role: "student", class_ids: [cls.id], created_at: Date.now(), prefs: {} }
    : { id: newId("u"), username, salt, pass_hash: hash, is_admin: !db.users.length, created_at: Date.now(), prefs: { concurrency: 3 } };
  db.users.push(user); save();
  const cookie = startSession(req, res, user);
  return [{ user: publicUser(user) }, { "Set-Cookie": cookie }];
});
route("POST", "/api/login", async (req) => {
  const b = await readBody(req, MAX_JSON);
  const username = String(b.username || "").trim();
  rateLimit("login:" + clientIp(req) + ":" + username.toLowerCase(), 10, 600000);
  const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  // 用户名不存在时也算一次哈希，免得从响应快慢猜出哪些用户名注册过
  if (!user) { hashPassword(b.password || "", DUMMY_SALT); throw new HttpError(401, "用户名或密码不对"); }
  if (!checkPassword(b.password || "", user)) throw new HttpError(401, "用户名或密码不对");
  if (user.disabled) throw new HttpError(403, "这个账号已被停用");
  return [{ user: publicUser(user) }, { "Set-Cookie": startSession(req, null, user) }];
});
route("POST", "/api/logout", async (req) => {
  const t = parseCookies(req).sid; if (t) { delete db.sessions[sha(t)]; save(); }
  return [{ ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) }];
});
route("POST", "/api/password", async (req) => {
  const u = requireUser(req); const b = await readBody(req, MAX_JSON);
  if (!checkPassword(b.old || "", u)) throw new HttpError(400, "原密码不对");
  if (String(b.password || "").length < 6) throw new HttpError(400, "新密码至少 6 位");
  const { salt, hash } = hashPassword(b.password); u.salt = salt; u.pass_hash = hash;
  for (const k in db.sessions) if (db.sessions[k].user_id === u.id) delete db.sessions[k];
  save();
  return [{ ok: true }, { "Set-Cookie": startSession(req, null, u) }];
});
route("PUT", "/api/prefs", async (req) => {
  const u = requireUser(req); const b = await readBody(req, MAX_JSON);
  const p = u.prefs || (u.prefs = {});
  for (const k of ["gradeProvider", "classProvider", "genProvider"]) if (k in b) p[k] = b[k] ? String(b[k]) : "";
  if ("effort" in b) { const n = Number(b.effort); p.effort = Number.isInteger(n) && n >= 0 && n <= 4 ? n : 0; }
  if ("concurrency" in b) p.concurrency = Math.max(1, Math.min(8, Number(b.concurrency) || 3));
  if ("hideAnswers" in b) p.hideAnswers = !!b.hideAnswers;
  if ("reviewHandwriting" in b) p.reviewHandwriting = !!b.reviewHandwriting;
  save(); return { prefs: p };
});

// AI 接口管理
route("GET", "/api/providers", async (req) => {
  const u = requireTeacher(req);
  return { providers: db.providers.filter((p) => providerVisibleTo(p, u)).map((p) => providerOut(p, u)) };
});
route("POST", "/api/providers", async (req) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_JSON);
  if (db.providers.filter((p) => p.owner_id === u.id).length >= 30) throw new HttpError(400, "最多添加 30 个接口");
  const p = Object.assign({ id: newId("p"), owner_id: u.id, created_at: Date.now() }, readProviderInput(b, u, null));
  db.providers.push(p); save();
  return { provider: providerOut(p, u) };
});
route("PUT", "/api/providers/:id", async (req, res, m) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_JSON);
  const p = db.providers.find((x) => x.id === m.id && x.owner_id === u.id); if (!p) throw new HttpError(404, "没有这个接口");
  Object.assign(p, readProviderInput(b, u, p)); save();
  return { provider: providerOut(p, u) };
});
route("DELETE", "/api/providers/:id", async (req, res, m) => {
  const u = requireTeacher(req);
  const i = db.providers.findIndex((x) => x.id === m.id && x.owner_id === u.id); if (i < 0) throw new HttpError(404, "没有这个接口");
  db.providers.splice(i, 1); save(); return { ok: true };
});
route("POST", "/api/providers/:id/test", async (req, res, m) => {
  const u = requireTeacher(req);
  const p = db.providers.find((x) => x.id === m.id && providerVisibleTo(x, u)); if (!p) throw new HttpError(404, "没有这个接口");
  const t0 = Date.now();
  const text = await callAI(p, "这是一次连接测试。请只回复：OK", [], null);
  return { ok: true, text: text.slice(0, 200), ms: Date.now() - t0 };
});
route("POST", "/api/ai/stream", async (req, res) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_AI);
  const p = db.providers.find((x) => x.id === String(b.provider_id || "") && providerVisibleTo(x, u));
  if (!p) throw new HttpError(400, "请先在「设置」里添加并选择一个 AI 接口");
  const prompt = String(b.prompt || ""); if (!prompt) throw new HttpError(400, "内容为空");
  if (prompt.length > 300000) throw new HttpError(413, "内容太多，请分批");
  const images = Array.isArray(b.images) ? b.images.slice(0, 20) : [];
  if (images.length && !p.vision) throw new HttpError(400, `「${p.name}」没有开启识图。请换一个支持图片的模型，或在设置里勾选“支持图片”`);
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
  const pp = requestProvider(p, b);
  try { bumpUsage(u, p.id, await streamAI(pp, prompt, images, res, ctl.signal)); }
  catch (e) { bumpUsage(u, p.id, false); throw e; }
  return null;
});
route("POST", "/api/ai/chat", async (req, res) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_AI);
  const p = db.providers.find((x) => x.id === String(b.provider_id || "") && providerVisibleTo(x, u));
  if (!p) throw new HttpError(400, "请先在「设置」里添加并选择一个 AI 接口");
  const prompt = String(b.prompt || ""); if (!prompt) throw new HttpError(400, "内容为空");
  if (prompt.length > 300000) throw new HttpError(413, "内容太多，请分批");
  const images = Array.isArray(b.images) ? b.images.slice(0, 20) : [];
  if (images.length && !p.vision) throw new HttpError(400, `「${p.name}」没有开启识图。请换一个支持图片的模型，或在设置里勾选“支持图片”`);
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
  const t0 = Date.now();
  const pp = requestProvider(p, b);
  let usage = null;
  try {
    const text = await callAI(pp, prompt, images, ctl.signal, u => { usage = u; });
    bumpUsage(u, p.id, true);
    return { text, ms: Date.now() - t0, usage };
  } catch (e) { bumpUsage(u, p.id, false); throw e; }
});

// 网页上出现过的报错存到 data/errors.log（超过 1 MB 换成 errors.log.1），排查时不用靠截图
const ERRLOG = path.join(DATA, "errors.log");
function logError(entry) {
  try {
    if (fs.existsSync(ERRLOG) && fs.statSync(ERRLOG).size > 1024 * 1024) fs.renameSync(ERRLOG, ERRLOG + ".1");
    fs.appendFileSync(ERRLOG, JSON.stringify(Object.assign({ time: new Date().toLocaleString("zh-CN", { hour12: false }) }, entry)) + "\n");
  } catch (e) {}
}
route("POST", "/api/log", async (req) => {
  rateLimit("log:" + clientIp(req), 60, 600000);
  const u = currentUser(req); const b = await readBody(req, 16 * 1024);
  const s = (v, n) => String(v ?? "").slice(0, n);
  logError({ user: u ? u.username : "", page: s(b.view, 20), kind: s(b.kind, 20), code: s(b.code, 40), message: s(b.message, 800), detail: s(b.detail, 1500), browser: s(req.headers["user-agent"], 160) });
  return { ok: true };
});

// 错题
const BookLibrary = require(path.join(__dirname, "public/js/book-library.js"));
const ExamTemplate = require(path.join(__dirname, "public/js/exam-template.js"));
if (!Array.isArray(db.book_collections)) db.book_collections = [];
const BookImages = require(path.join(__dirname, "public/js/book-images.js"));
const NativeSearch = require(path.join(__dirname, "lib/local-search.js"));
const localSearchPending = new Map();
const MISTAKE_FIELDS = ["reading_review", "exam_id", "exam_question_id", "subject", "grade", "student", "student_ref", "batch_id", "source", "no", "question", "student_answer", "correct_answer", "explanation", "verdict", "knowledge_points", "error_type", "image_id", "box", "error_box", "img_ar", "figure_box", "figure", "mastered", "similar", "created_at", "group_id", "group_no", "stem", "hint", "image_search", "book_favorite", "book_collection_ids"];
function cleanMistake(b) {
  const o = {};
  for (const k of MISTAKE_FIELDS) if (k in b) o[k] = b[k];
  if ("image_search" in o) { try { o.image_search = BookImages.cleanIndex(o.image_search); } catch (e) { throw new HttpError(400, e.message); } }
  if ("book_favorite" in o && typeof o.book_favorite !== "boolean") throw new HttpError(400, "收藏状态无效");
  if ("book_collection_ids" in o) { try { o.book_collection_ids = BookLibrary.collectionIds(o.book_collection_ids); } catch(e) { throw new HttpError(400,e.message); } }
  for (const k of ["exam_id", "exam_question_id"]) if (k in o && (typeof o[k] !== "string" || o[k].length > 80)) throw new HttpError(400, "试卷题目标识无效");
  if (!!o.exam_id !== !!o.exam_question_id) throw new HttpError(400, "试卷题目标识不完整");
  if (JSON.stringify(o).length > 200000) throw new HttpError(413, "这道题内容太长");
  return o;
}
function checkBookCollections(m, u) {
  if (m.book_collection_ids && m.book_collection_ids.some(id => !db.book_collections.some(c => c.id === id && c.user_id === u.id))) throw new HttpError(404, "专题不存在，请刷新后重试");
}
function ownBookCollection(id, u) {
  const c = db.book_collections.find(c => c.id === id && c.user_id === u.id);
  if (!c) throw new HttpError(404, "没有这个专题");
  return c;
}
function bookCollectionName(value, u, except) {
  let name; try { name = BookLibrary.collectionName(value); } catch(e) { throw new HttpError(400, e.message); }
  if (db.book_collections.some(c => c.user_id === u.id && c.id !== except && c.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, "已有同名专题");
  return name;
}
// 公共标准账号隔离；每次修改需匹配版本，学生卷保留自身快照。
const templateOut = ({user_id,...t}) => t;
function ownExamTemplate(id,u){
  const t=db.exam_templates.find(t=>t.id===id&&t.user_id===u.id);
  if(!t)throw new HttpError(404,"没有这份同卷标准");return t;
}
function cleanExamTemplate(b){try{return ExamTemplate.clean(b)}catch(e){throw new HttpError(400,e.message)}}
route("GET", "/api/exam/templates", async req => {
  const u=requireTeacher(req);
  return {templates:db.exam_templates.filter(t=>t.user_id===u.id).map(({entries,instructions,...t})=>templateOut(t))};
});
route("GET", "/api/exam/templates/:id", async (req,res,params) => {
  const u=requireTeacher(req);return {template:templateOut(ownExamTemplate(params.id,u))};
});
route("POST", "/api/exam/templates", async req => {
  const u=requireTeacher(req),b=await readBody(req,MAX_JSON),content=cleanExamTemplate(b);
  if(db.exam_templates.filter(t=>t.user_id===u.id).length>=100)throw new HttpError(400,"最多保存 100 份同卷标准");
  const t={...content,id:newId("et"),user_id:u.id,version:1,created_at:Date.now(),updated_at:Date.now()};
  db.exam_templates.push(t);save();return {template:templateOut(t)};
});
route("PATCH", "/api/exam/templates/:id", async (req,res,params) => {
  const u=requireTeacher(req),b=await readBody(req,MAX_JSON),t=ownExamTemplate(params.id,u);
  if(b.version!==t.version)throw new HttpError(409,"模板已在别处修改，请刷新、重新载入后核对");
  const content=cleanExamTemplate(b);Object.assign(t,content,{version:t.version+1,updated_at:Date.now()});save();return {template:templateOut(t)};
});
route("DELETE", "/api/exam/templates/:id", async (req,res,params) => {
  const u=requireTeacher(req),b=await readBody(req,MAX_JSON),t=ownExamTemplate(params.id,u);
  if(b.version!==t.version)throw new HttpError(409,"模板已在别处修改，请重新载入后删除");
  db.exam_templates=db.exam_templates.filter(x=>x!==t);save();return {ok:true};
});
// 班级原卷与逐题进度独立保存；不占用单卷草稿，也不替换旧多人历史。
const ExamClassEngine=require(path.join(__dirname,'lib/exam-class.js'));
const examClasses=ExamClassEngine.create({dir:path.join(DATA,'exam-batches'),
  atomic(file,value){withRetry(()=>fs.writeFileSync(file+'.tmp',value,{mode:0o600}));withRetry(()=>fs.renameSync(file+'.tmp',file));},
  checkProviders(owner,selected){
    const u=db.users.find(u=>u.id===owner&&!u.disabled);if(!u)throw new HttpError(401,'请重新登录');
    for(const s of selected){const p=db.providers.find(p=>p.id===s.id&&providerVisibleTo(p,u));if(!p||!p.vision)throw new HttpError(400,'请选择可用的识图接口');}
  },
  async ask(owner,prompt,opts){
    const u=db.users.find(u=>u.id===owner&&!u.disabled),p=db.providers.find(p=>p.id===opts.provider&&u&&providerVisibleTo(p,u));
    if(!p||!p.vision)throw new HttpError(403,'批改接口已不可用，请暂停并重新选择');
    const pp=requestProvider(p,{effort:opts.effort,max_tokens:Math.min(32768,opts.maxTokens||8192,p.max_tokens||32768)});
    let answer='',failure=null,ended=false;
    const consume=chunk=>{for(const line of String(chunk||'').split('\n')){if(!line.trim())continue;const event=JSON.parse(line);if(event.t==='text')answer+=event.d||'';if(event.t==='usage')opts.onUsage?.(event.usage);if(event.t==='error')failure=new HttpError(event.status||502,event.message);}};
    const sink={get writableEnded(){return ended;},writeHead(){},write:consume,end(chunk){consume(chunk);ended=true;},destroy(){ended=true;}};
    try{const ok=await streamAI(pp,prompt,opts.images||[],sink,opts.signal);if(!ok||failure)throw failure||new HttpError(499,'批改已停止');const result=ExamClassEngine.parse(answer);bumpUsage(u,p.id,true);return result;}
    catch(e){bumpUsage(u,p.id,false);throw e;}
  },
  syncBook(b,s,q){
    const existing=db.mistakes.find(m=>m.user_id===b.owner&&m.exam_id===b.id+'-'+s.id&&m.exam_question_id===q.id);
    if(!require(path.join(__dirname,'public/js/exam-core.js')).canCollect(q)){if(existing){db.mistakes=db.mistakes.filter(m=>m!==existing);if(existing.image_id&&!db.mistakes.some(m=>m.image_id===existing.image_id))removeImage(existing.image_id);flush();}return;}
    if(!existing&&db.mistakes.filter(m=>m.user_id===b.owner).length>=20000)throw Error('错题本已满，请整理后点“同步错题”');
    const r=q.result,region=q.regions[q.regions.length-1],page=s.pages.find(p=>p.n===region.page);
    const imageId=existing?.image_id&&db.images[existing.image_id]?existing.image_id:newId('i');
    if(!db.images[imageId]){fs.copyFileSync(path.join(DATA,'exam-batches',b.id,s.id,'page-'+page.n+'.jpg'),path.join(DATA,'images',imageId+'.jpg'));db.images[imageId]={user_id:b.owner,ext:'.jpg',created_at:Date.now()};}
    const item={exam_id:b.id+'-'+s.id,exam_question_id:q.id,batch_id:b.id,student:s.name,student_ref:s.id,subject:b.subject,grade:b.grade,source:b.name,no:q.no,question:r.question||q.question,stem:r.stem||q.stem,group_no:q.group,group_id:b.id+'-'+s.id+'-'+q.group,student_answer:r.student_answer,correct_answer:r.correct_answer,explanation:r.explanation,verdict:r.verdict,reading_review:r.reading_review||null,knowledge_points:r.knowledge_points||[],error_type:r.error_type,image_id:imageId,box:region.box,error_box:null,img_ar:page.w/page.h};
    if(existing)Object.assign(existing,item);else db.mistakes.push({...item,id:newId('m'),user_id:b.owner,created_at:Date.now(),mastered:false,similar:[]});flush();
  }
});
async function classAction(req,fn){const u=requireTeacher(req);try{return await fn(u)}catch(e){if(e.status&&!(e instanceof HttpError))throw new HttpError(e.status,e.message);throw e;}}
route('GET','/api/exam/batches',req=>classAction(req,u=>({batches:examClasses.list(u.id)})));
route('POST','/api/exam/batches',req=>classAction(req,async u=>{const b=await readBody(req,MAX_JSON),standard=ownExamTemplate(String(b.template_id||''),u);if(b.template_version!==standard.version)throw new HttpError(409,'评分标准已修改，请刷新后重新核对');return {batch:examClasses.add(u.id,b,standard)};}));
route('GET','/api/exam/batches/:id',(req,res,m)=>classAction(req,u=>({batch:examClasses.get(u.id,m.id)})));
route('POST','/api/exam/batches/:id/students',(req,res,m)=>classAction(req,async u=>({batch:examClasses.addStudent(u.id,m.id,await readBody(req,MAX_JSON))})));
route('PUT','/api/exam/batches/:id/students/:sid/files',(req,res,m)=>classAction(req,async u=>({batch:examClasses.upload(u.id,m.id,m.sid,await readBody(req,76*1024*1024))})));
route('PATCH','/api/exam/batches/:id/students/:sid',(req,res,m)=>classAction(req,async u=>({batch:examClasses.updateStudent(u.id,m.id,m.sid,await readBody(req,MAX_JSON))})));
route('PATCH','/api/exam/batches/:id/students/:sid/questions/:qid',(req,res,m)=>classAction(req,async u=>({batch:examClasses.review(u.id,m.id,m.sid,m.qid,await readBody(req,MAX_JSON))})));
route('POST','/api/exam/batches/:id/start',(req,res,m)=>classAction(req,async u=>({batch:examClasses.start(u.id,m.id,await readBody(req,MAX_JSON))})));
route('POST','/api/exam/batches/:id/pause',(req,res,m)=>classAction(req,u=>({batch:examClasses.pause(u.id,m.id)})));
route('POST','/api/exam/batches/:id/sync',(req,res,m)=>classAction(req,u=>({batch:examClasses.sync(u.id,m.id)})));
route('GET','/api/exam/batches/:id/students/:sid/assets/:asset',(req,res,m)=>classAction(req,u=>{const file=examClasses.asset(u.id,m.id,m.sid,m.asset==='original'?'original.pdf':m.asset+'.jpg');if(!fs.existsSync(file))throw new HttpError(404,'文件尚未上传');sendFile(res,file,'private, no-store');return null;}));
route("GET", "/api/book/collections", async req => {
  const u = requireUser(req);
  return { collections: db.book_collections.filter(c => c.user_id === u.id).map(({user_id,...c}) => c) };
});
route("POST", "/api/book/collections", async req => {
  const u = requireUser(req), b = await readBody(req, MAX_JSON);
  if (db.book_collections.filter(c => c.user_id === u.id).length >= 100) throw new HttpError(400, "最多创建 100 个专题");
  const c = {id:newId("bc"),user_id:u.id,name:bookCollectionName(b.name,u),created_at:Date.now()};
  db.book_collections.push(c);save();const {user_id,...out}=c;return {collection:out};
});
route("PATCH", "/api/book/collections/:id", async (req,res,params) => {
  const u=requireUser(req),c=ownBookCollection(params.id,u),b=await readBody(req,MAX_JSON);
  c.name=bookCollectionName(b.name,u,c.id);save();const {user_id,...out}=c;return {collection:out};
});
route("DELETE", "/api/book/collections/:id", async (req,res,params) => {
  const u=requireUser(req),c=ownBookCollection(params.id,u);
  db.book_collections=db.book_collections.filter(x=>x!==c);
  for(const m of db.mistakes)if(m.user_id===u.id&&Array.isArray(m.book_collection_ids))m.book_collection_ids=m.book_collection_ids.filter(id=>id!==c.id);
  save();return {ok:true};
});
route("PATCH", "/api/book/organize", async req => {
  const u=requireUser(req),b=await readBody(req,MAX_JSON*5);
  if(!Array.isArray(b.ids)||!b.ids.length||b.ids.length>20000||b.ids.some(id=>typeof id!=="string"))throw new HttpError(400,"请选择要整理的题目");
  const ids=new Set(b.ids),items=db.mistakes.filter(m=>m.user_id===u.id&&ids.has(m.id));
  if(items.length!==ids.size)throw new HttpError(404,"部分题目不存在，请刷新后重试");
  if("favorite" in b&&typeof b.favorite!=="boolean")throw new HttpError(400,"收藏状态无效");
  if(b.add_collection)ownBookCollection(b.add_collection,u);
  if(b.remove_collection)ownBookCollection(b.remove_collection,u);
  if(!("favorite" in b)&&!b.add_collection&&!b.remove_collection)throw new HttpError(400,"请选择整理方式");
  if(b.add_collection&&items.some(m=>!(m.book_collection_ids||[]).includes(b.add_collection)&&(m.book_collection_ids||[]).length>=100))throw new HttpError(400,"一道题最多加入 100 个专题");
  for(const m of items){
    if("favorite" in b)m.book_favorite=b.favorite;
    if(b.add_collection)m.book_collection_ids=[...new Set([...(m.book_collection_ids||[]),b.add_collection])];
    if(b.remove_collection)m.book_collection_ids=(m.book_collection_ids||[]).filter(id=>id!==b.remove_collection);
  }
  save();return {items:items.map(m=>({id:m.id,book_favorite:!!m.book_favorite,book_collection_ids:m.book_collection_ids||[]}))};
});
route("GET", "/api/mistakes", async (req) => {
  const u = requireUser(req);
  return { mistakes: db.mistakes.filter((m) => m.user_id === u.id).sort((a, b) => (b.created_at || 0) - (a.created_at || 0)).map(({ user_id, ...m }) => m) };
});
route("GET", "/api/search/local-status", async req => {
  requireUser(req);
  return { available: NativeSearch.available, engine: "macos-vision" };
});
route("POST", "/api/mistakes/:id/local-search", async (req, res, params) => {
  const u = requireUser(req), x = db.mistakes.find(m => m.id === params.id && m.user_id === u.id);
  if (!x) throw new HttpError(404, "没有这道题");
  const existing = BookImages.current(x);
  if (existing) return { image_search: existing };
  if (!NativeSearch.available) throw new HttpError(503, "图片本机识别目前支持 Mac；普通文字搜索仍可使用。");
  const imageId = String(x.image_id || ""), im = db.images[imageId];
  const canRead = im && (im.user_id === u.id || (im.teacher_ids || []).includes(u.id) || (im.class_ids || []).some(c => (u.class_ids || []).includes(c)));
  if (!canRead || !/^[\w-]{4,100}$/.test(imageId) || ![".jpg", ".png", ".webp", ".gif"].includes(im.ext)) throw new HttpError(404, "原图无法读取");
  const sourceKey = BookImages.key(x), pendingKey = u.id + ":" + sourceKey;
  if (!localSearchPending.has(pendingKey)) {
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    const box = BookImages.box(x);
    const pending = NativeSearch.recognize({file: path.join(DATA, "images", imageId + im.ext), box, cacheDir: path.join(DATA, "cache", "local-search"), signal: controller.signal}).then(raw => {
      const index = BookImages.cleanIndex({...raw, version: 1, engine: "macos-vision", source_key: sourceKey, scope: box ? "question" : "page", updated_at: Date.now()});
      // 相同原图及区域只识别一次；绝不向其他账号复制结果。
      for (const m of db.mistakes) if (m.user_id === u.id && BookImages.key(m) === sourceKey) m.image_search = index;
      save(); return index;
    }).finally(() => localSearchPending.delete(pendingKey));
    localSearchPending.set(pendingKey, pending);
  }
  try {
    const index = await localSearchPending.get(pendingKey);
    if (BookImages.key(x) !== sourceKey) throw new HttpError(409, "原图或定位已改变，请重新识别");
    return { image_search: index };
  } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(503, e.message || "本机图片识别暂未完成"); }
});
route("POST", "/api/mistakes", async (req) => {
  const u = requireUser(req); const b = await readBody(req, MAX_JSON * 5);
  const list = Array.isArray(b.items) ? b.items : [b];
  const cleanList = list.map(cleanMistake), seenExamKeys = new Set();
  cleanList.forEach(m => checkBookCollections(m, u));
  const additions = cleanList.filter(x => {
    if (!x.exam_id) return true;
    const key = JSON.stringify([x.exam_id, x.exam_question_id]);
    if (seenExamKeys.has(key)) return false;
    seenExamKeys.add(key);
    return !db.mistakes.some(y => y.user_id === u.id && y.exam_id === x.exam_id && y.exam_question_id === x.exam_question_id);
  }).length;
  if (db.mistakes.filter((m) => m.user_id === u.id).length + additions > 20000) throw new HttpError(400, "错题本已满（2 万题），请先删掉一些");
  const out = list.map((x, index) => {
    const clean = cleanList[index];
    if (clean.exam_id && clean.exam_question_id) {
      const existing = db.mistakes.find(y => y.user_id === u.id && y.exam_id === clean.exam_id && y.exam_question_id === clean.exam_question_id);
      if (existing) { const { user_id, ...pub } = existing; return pub; }
    }
    const m = Object.assign(clean, { id: /^[\w-]{4,64}$/.test(String(x.id || "")) ? String(x.id) : newId("m"), user_id: u.id });
    if (!m.created_at) m.created_at = Date.now();
    if (db.mistakes.some((y) => y.id === m.id)) m.id = newId("m");
    db.mistakes.push(m); const { user_id, ...pub } = m; return pub;
  });
  save(); return { items: out };
});
route("PATCH", "/api/mistakes/:id", async (req, res, m) => {
  const u = requireUser(req); const b = await readBody(req, MAX_JSON);
  const x = db.mistakes.find((y) => y.id === m.id && y.user_id === u.id); if (!x) throw new HttpError(404, "没有这道题");
  const patch = cleanMistake(b);
  checkBookCollections(patch, u);
  if (patch.image_search && patch.image_search.source_key !== BookImages.key({ ...x, ...patch })) throw new HttpError(409, "原图或题目定位已改变，请重新识别图片");
  Object.assign(x, patch); save();
  const { user_id, ...pub } = x; return { item: pub };
});
route("DELETE", "/api/mistakes/:id", async (req, res, m) => {
  const u = requireUser(req);
  const i = db.mistakes.findIndex((y) => y.id === m.id && y.user_id === u.id); if (i < 0) throw new HttpError(404, "没有这道题");
  const [x] = db.mistakes.splice(i, 1);
  if (x.image_id && !db.mistakes.some((y) => y.image_id === x.image_id)) removeImage(x.image_id);
  save(); return { ok: true };
});

// 图片
function removeImage(id) {
  const im = db.images[id]; if (!im) return;
  delete db.images[id]; fs.unlink(path.join(DATA, "images", id + im.ext), () => {});
}
route("POST", "/api/images", async (req) => {
  const u = requireUser(req); const b = await readBody(req, 15 * 1024 * 1024);
  const x = dataUrlParts(b.data);
  const ext = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" }[x.media];
  const id = newId("i");
  fs.writeFileSync(path.join(DATA, "images", id + ext), Buffer.from(x.data, "base64"));
  db.images[id] = { user_id: u.id, ext, created_at: Date.now() }; save();
  return { id };
});
route("GET", "/api/images/:id", async (req, res, m) => {
  const u = requireUser(req);
  const im = db.images[m.id];
  const ok = im && (im.user_id === u.id || (im.teacher_ids || []).includes(u.id) || (im.class_ids || []).some((c) => (u.class_ids || []).includes(c)));
  if (!ok) throw new HttpError(404, "没有这张图");
  sendFile(res, path.join(DATA, "images", m.id + im.ext), "private, max-age=86400");
  return null;
});

// 多人批改记录
route("PUT", "/api/batches/:id", async (req, res, m) => {
  const u = requireUser(req); const b = await readBody(req, MAX_JSON * 5);
  let x = db.batches.find((y) => y.id === m.id);
  if (x && x.user_id !== u.id) throw new HttpError(403, "无权修改");
  const data = { id: m.id, user_id: u.id, created_at: Number(b.created_at) || Date.now(), updated_at: Date.now(), key: b.key || null, students: Array.isArray(b.students) ? b.students : [] };
  if (x) Object.assign(x, data); else db.batches.push(data);
  const mine = db.batches.filter((y) => y.user_id === u.id).sort((a, b) => b.created_at - a.created_at);
  if (mine.length > 50) { const drop = new Set(mine.slice(50).map((y) => y.id)); db.batches = db.batches.filter((y) => !drop.has(y.id)); }
  save(); return { ok: true };
});
route("GET", "/api/batches/latest", async (req) => {
  const u = requireUser(req);
  const x = db.batches.filter((y) => y.user_id === u.id).sort((a, b) => b.created_at - a.created_at)[0];
  if (!x) return { batch: null };
  const { user_id, ...pub } = x; return { batch: pub };
});

/* ---------------- 班级作业：老师发布作业，学生在手机上拍照提交，老师用 AI 批改并总结 ---------------- */
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉了容易看错的 0 O 1 I L
function newClassCode() {
  for (;;) { let c = ""; for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; if (!db.classes.some((x) => x.code === c)) return c; }
}
const str = (v, n) => String(v ?? "").trim().slice(0, n);
function myClass(u, id) { const c = db.classes.find((x) => x.id === id && x.teacher_id === u.id); if (!c) throw new HttpError(404, "没有这个班级"); return c; }
function myAssignment(u, id) { const a = db.assignments.find((x) => x.id === id && x.teacher_id === u.id); if (!a) throw new HttpError(404, "没有这份作业"); return a; }
const studentsOf = (cls) => db.users.filter((x) => x.role === "student" && (x.class_ids || []).includes(cls.id));
/* 只收自己上传的图片，并把查看权限给到对应的人 */
function claimImages(u, ids, grant) {
  const out = [];
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, 20)) {
    const im = db.images[String(id)]; if (!im || im.user_id !== u.id) continue;
    for (const [k, v] of Object.entries(grant)) { im[k] = im[k] || []; if (!im[k].includes(v)) im[k].push(v); }
    out.push(String(id));
  }
  return out;
}
function assignmentOut(a) {
  const subs = db.submissions.filter((x) => x.assignment_id === a.id);
  const { teacher_id, ...pub } = a;
  return Object.assign(pub, { submitted: subs.length, graded: subs.filter((x) => x.result).length });
}

// 老师在本机（localhost）打开时，学生端链接要换成局域网地址，手机才打得开。198.18.x 是代理软件的虚拟网卡，排除掉
route("GET", "/api/lan", async (req) => {
  requireTeacher(req);
  const addrs = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === "IPv4" && !a.internal && !/^198\.1[89]\./.test(a.address)) addrs.push(a.address);
  return { addrs, port: PORT };
});

// 老师：班级
route("GET", "/api/classes", async (req) => {
  const u = requireTeacher(req);
  return { classes: db.classes.filter((c) => c.teacher_id === u.id).map((c) => ({ id: c.id, name: c.name, code: c.code, created_at: c.created_at, students: studentsOf(c).map((x) => ({ id: x.id, name: x.username, joined_at: x.created_at })) })) };
});
route("POST", "/api/classes", async (req) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_JSON);
  const name = str(b.name, 40); if (!name) throw new HttpError(400, "请填写班级名称");
  if (db.classes.filter((c) => c.teacher_id === u.id).length >= 50) throw new HttpError(400, "最多 50 个班级");
  const c = { id: newId("c"), teacher_id: u.id, name, code: newClassCode(), created_at: Date.now() };
  db.classes.push(c); save(); return { class: { id: c.id, name: c.name, code: c.code, students: [] } };
});
route("POST", "/api/classes/:id/remove", async (req, res, m) => {
  const u = requireTeacher(req); const c = myClass(u, m.id); const b = await readBody(req, MAX_JSON);
  const st = studentsOf(c).find((x) => x.id === String(b.student_id || "")); if (!st) throw new HttpError(404, "班里没有这个学生");
  st.class_ids = st.class_ids.filter((x) => x !== c.id); save(); return { ok: true };
});

// 老师：作业
route("GET", "/api/assignments", async (req) => {
  const u = requireTeacher(req);
  return { assignments: db.assignments.filter((a) => a.teacher_id === u.id).sort((x, y) => y.created_at - x.created_at).map(assignmentOut) };
});
route("POST", "/api/assignments", async (req) => {
  const u = requireTeacher(req); const b = await readBody(req, MAX_JSON);
  const c = myClass(u, String(b.class_id || ""));
  const title = str(b.title, 80); if (!title) throw new HttpError(400, "请填写作业标题");
  const a = { id: newId("a"), class_id: c.id, teacher_id: u.id, title, desc: str(b.desc, 4000), key: str(b.key, 20000), subject: str(b.subject, 10), grade: str(b.grade, 10),
    due_at: Number(b.due_at) || null, images: claimImages(u, b.images, { class_ids: c.id }), show_answers: !!b.show_answers, published: false, summary: null, created_at: Date.now() };
  db.assignments.push(a); save(); return { assignment: assignmentOut(a) };
});
route("PATCH", "/api/assignments/:id", async (req, res, m) => {
  const u = requireTeacher(req); const a = myAssignment(u, m.id); const b = await readBody(req, MAX_JSON);
  for (const k of ["title", "desc", "key", "subject", "grade"]) if (k in b) a[k] = str(b[k], k === "key" ? 20000 : k === "desc" ? 4000 : 80);
  if ("due_at" in b) a.due_at = Number(b.due_at) || null;
  if (b.published && db.submissions.some((x) => x.assignment_id === a.id && x.result && (x.result.questions || []).some((q) => q.verdict === "review"))) throw new HttpError(400, "还有待核对的小问，请老师确认后再发布结果");
  for (const k of ["show_answers", "published"]) if (k in b) a[k] = !!b[k];
  if ("summary" in b) a.summary = b.summary && typeof b.summary === "object" ? JSON.parse(JSON.stringify(b.summary).slice(0, 60000)) : null;
  save(); return { assignment: assignmentOut(a) };
});
route("DELETE", "/api/assignments/:id", async (req, res, m) => {
  const u = requireTeacher(req); const a = myAssignment(u, m.id);
  db.assignments = db.assignments.filter((x) => x !== a); db.submissions = db.submissions.filter((x) => x.assignment_id !== a.id);
  save(); return { ok: true };
});
route("GET", "/api/assignments/:id/submissions", async (req, res, m) => {
  const u = requireTeacher(req); const a = myAssignment(u, m.id);
  const cls = db.classes.find((c) => c.id === a.class_id);
  const subs = db.submissions.filter((x) => x.assignment_id === a.id);
  // 班里每个学生一行，没交的也列出来
  const rows = (cls ? studentsOf(cls) : []).map((st) => ({ student_id: st.id, name: st.username, submission: subs.find((x) => x.student_id === st.id) || null }));
  for (const x of subs) if (!rows.some((r) => r.student_id === x.student_id)) { const st = db.users.find((y) => y.id === x.student_id); rows.push({ student_id: x.student_id, name: st ? st.username : "（已退出）", submission: x }); }
  return { assignment: assignmentOut(a), rows };
});
route("PUT", "/api/submissions/:id/result", async (req, res, m) => {
  const u = requireTeacher(req); const x = db.submissions.find((y) => y.id === m.id);
  const a = x && db.assignments.find((a) => a.id === x.assignment_id && a.teacher_id === u.id);
  if (!x || !a) throw new HttpError(404, "没有这份提交");
  const b = await readBody(req, MAX_JSON * 2);
  if (b.result === null) { x.result = null; x.graded_at = null; }
  else { if (!b.result || typeof b.result !== "object") throw new HttpError(400, "批改结果格式不对"); const j = JSON.stringify(b.result); if (j.length > 400000) throw new HttpError(413, "批改结果太长"); x.result = JSON.parse(j); x.graded_at = Date.now(); }
  a.summary = null; a.published = false;
  save(); return { ok: true };
});

// 学生
/* 给学生看的批改结果：老师没发布就不给；老师没允许就去掉正确答案和解析，只留对错和提示 */
function resultForStudent(a, x) {
  if (!x || !x.result || !a.published || (x.result.questions || []).some((q) => q.verdict === "review")) return null;
  const r = x.result;
  return { score: r.score || null, summary: r.summary || "", questions: (r.questions || []).map((q) => {
    const o = { no: q.no, question: q.question, stem: q.stem || "", student_answer: q.student_answer, verdict: q.verdict, hint: q.hint || "", error_type: q.error_type || "" };
    if (a.show_answers) { o.correct_answer = q.correct_answer; o.explanation = q.explanation; }
    return o;
  }) };
}
route("GET", "/api/student/assignments", async (req) => {
  const u = requireStudent(req);
  const list = db.assignments.filter((a) => (u.class_ids || []).includes(a.class_id)).sort((x, y) => y.created_at - x.created_at);
  return { assignments: list.map((a) => {
    const x = db.submissions.find((y) => y.assignment_id === a.id && y.student_id === u.id);
    const cls = db.classes.find((c) => c.id === a.class_id);
    return { id: a.id, class_name: cls ? cls.name : "", title: a.title, desc: a.desc, subject: a.subject, due_at: a.due_at, images: a.images, created_at: a.created_at,
      submission: x ? { images: x.images, text: x.text, submitted_at: x.submitted_at, graded: !!x.result } : null, result: resultForStudent(a, x) };
  }) };
});
route("POST", "/api/student/assignments/:id/submit", async (req, res, m) => {
  const u = requireStudent(req); const b = await readBody(req, MAX_JSON);
  const a = db.assignments.find((y) => y.id === m.id && (u.class_ids || []).includes(y.class_id)); if (!a) throw new HttpError(404, "没有这份作业");
  let x = db.submissions.find((y) => y.assignment_id === a.id && y.student_id === u.id);
  if (x && x.result) throw new HttpError(400, "老师已经批改了，不能再改");
  const images = claimImages(u, b.images, { teacher_ids: a.teacher_id });
  const text = str(b.text, 20000);
  if (!images.length && !text) throw new HttpError(400, "请先拍照或写上答案");
  if (!x) { x = { id: newId("s"), assignment_id: a.id, student_id: u.id }; db.submissions.push(x); }
  Object.assign(x, { images, text, submitted_at: Date.now(), result: null });
  save(); return { ok: true, submitted_at: x.submitted_at };
});
route("POST", "/api/student/join", async (req) => {
  const u = requireStudent(req); const b = await readBody(req, MAX_JSON);
  const c = db.classes.find((y) => y.code === String(b.code || "").trim().toUpperCase()); if (!c) throw new HttpError(400, "班级码不对，请向老师核对");
  u.class_ids = u.class_ids || []; if (!u.class_ids.includes(c.id)) u.class_ids.push(c.id);
  save(); return { user: publicUser(u) };
});

// 管理员
route("GET", "/api/admin/users", async (req) => {
  requireAdmin(req);
  return {
    allowRegister: !!db.settings.allowRegister,
    users: db.users.map((u) => ({
      id: u.id, username: u.username, is_admin: !!u.is_admin, disabled: !!u.disabled, created_at: u.created_at,
      mistakes: db.mistakes.filter((m) => m.user_id === u.id).length,
      providers: db.providers.filter((p) => p.owner_id === u.id).length,
      calls: (db.usage[u.id] || {}).calls || 0, last: (db.usage[u.id] || {}).last || 0,
    })),
  };
});
route("PUT", "/api/admin/settings", async (req) => {
  requireAdmin(req); const b = await readBody(req, MAX_JSON);
  if ("allowRegister" in b) db.settings.allowRegister = !!b.allowRegister;
  save(); return { allowRegister: db.settings.allowRegister };
});
route("POST", "/api/admin/users/:id/password", async (req, res, m) => {
  requireAdmin(req); const b = await readBody(req, MAX_JSON);
  const u = db.users.find((x) => x.id === m.id); if (!u) throw new HttpError(404, "没有这个用户");
  if (String(b.password || "").length < 6) throw new HttpError(400, "密码至少 6 位");
  const { salt, hash } = hashPassword(b.password); u.salt = salt; u.pass_hash = hash;
  for (const k in db.sessions) if (db.sessions[k].user_id === u.id) delete db.sessions[k];
  save(); return { ok: true };
});
route("POST", "/api/admin/users/:id/disable", async (req, res, m) => {
  const me = requireAdmin(req); const b = await readBody(req, MAX_JSON);
  const u = db.users.find((x) => x.id === m.id); if (!u) throw new HttpError(404, "没有这个用户");
  if (u.id === me.id) throw new HttpError(400, "不能停用自己");
  u.disabled = !!b.disabled;
  if (u.disabled) for (const k in db.sessions) if (db.sessions[k].user_id === u.id) delete db.sessions[k];
  save(); return { ok: true };
});

/* ---------------- 服务器 ---------------- */
const server = http.createServer(async (req, res) => {
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  try {
    let p;
    try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch (e) { throw new HttpError(400, "地址不对"); }
    if (p.startsWith("/api/")) {
      // 防跨站请求：写操作必须是 JSON，且来源一致
      if (req.method !== "GET") {
        const ct = String(req.headers["content-type"] || "");
        if (!ct.includes("application/json")) throw new HttpError(415, "请求格式不对");
        const origin = req.headers.origin;
        if (origin) {
          const host = (TRUST_PROXY && req.headers["x-forwarded-host"]) || req.headers.host;
          if (new URL(origin).host !== host) throw new HttpError(403, "来源不一致");
        }
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(p); if (!m) continue;
        const out = await r.fn(req, res, m.groups || {});
        if (out === null) return;
        if (Array.isArray(out)) return send(res, 200, out[0], out[1]);
        return send(res, 200, out);
      }
      throw new HttpError(404, "没有这个接口");
    }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
    const vm = /^\/vendor\/(\w+)\/(.+)$/.exec(p);
    if (vm) return sendFile(res, await getVendor(vm[1], vm[2]), "public, max-age=31536000, immutable");
    let file = path.join(PUB, p === "/" ? "index.html" : p === "/student" || p === "/student/" ? "student.html" : p);
    if (!file.startsWith(PUB + path.sep) && file !== PUB) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUB, "index.html");
    return sendFile(res, file);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) { console.error(e); logError({ page: "server", code: "500", message: String(e && e.stack || e).slice(0, 1500) }); }
    if (res.headersSent) return res.end();
    if (status === 499) { res.destroy(); return; }
    send(res, status, { error: e instanceof HttpError ? e.message : "服务器出错了" });
  }
});
server.requestTimeout = AI_TIMEOUT + 60000;
server.headersTimeout = 60000;
server.listen(PORT, HOST, () => {
  const addrs = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === "IPv4" && !a.internal) addrs.push(a.address);
  console.log("\n  红笔错题本已启动");
  console.log("  本机访问：  http://localhost:" + PORT);
  addrs.forEach((a) => console.log("  局域网访问：http://" + a + ":" + PORT));
  console.log("  数据目录：  " + DATA);
  if (!db.users.length) console.log("\n  第一个注册的账号会成为管理员。");
  console.log("\n  按 Ctrl+C 停止。\n");
});
