import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  timingSafeEqual,
  createHash,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent, fetch as undiciFetch, request } from 'undici';
import ipaddr from 'ipaddr.js';
const derive = (pass: string, salt: Buffer) =>
  new Promise<Buffer>((ok, no) => scrypt(pass, salt, 64, (e, b) => (e ? no(e) : ok(b))));
export async function hashPassword(pass: string) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await derive(pass, salt)).toString('hex');
}
export async function verifyPassword(pass: string, hash: string) {
  if (!/^[\da-f]{32}:[\da-f]{128}$/.test(hash)) return false;
  const [s, h] = hash.split(':');
  return timingSafeEqual(await derive(pass, Buffer.from(s, 'hex')), Buffer.from(h, 'hex'));
}
export const newSessionToken = () => randomBytes(32).toString('base64url');
export const sessionId = (token: string) => createHash('sha256').update(token).digest('hex');
export class SecretBox {
  private readonly key: Buffer;
  constructor(hex: string) {
    if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('KEY_ENCRYPTION_KEY must be 32 bytes in hex');
    this.key = Buffer.from(hex, 'hex');
  }
  seal(value: string, context: string) {
    const iv = randomBytes(12),
      c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(context));
    const out = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), out]).toString('base64url');
  }
  open(value: string, context: string) {
    const b = Buffer.from(value, 'base64url');
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
}
export class LoginLimiter {
  private readonly buckets = new Map<string, { count: number; until: number }>();
  constructor(
    private readonly max = 8,
    private readonly windowMs = 60000,
  ) {}
  private pruneExpired(now: number) {
    for (const [k, v] of this.buckets) {
      if (v.until <= now) this.buckets.delete(k);
    }
  }
  take(key: string, now = Date.now()) {
    if (this.buckets.size >= 10000 && !this.buckets.has(key)) {
      this.pruneExpired(now);
      if (this.buckets.size >= 10000) return false;
    }
    const b = this.buckets.get(key);
    if (!b || b.until <= now) {
      this.buckets.set(key, { count: 1, until: now + this.windowMs });
      return true;
    }
    return b.count++ < this.max;
  }
  check(key: string, now = Date.now()) {
    return this.take(key, now);
  }
  isBlocked(key: string, now = Date.now()) {
    const b = this.buckets.get(key);
    if (!b) return false;
    if (b.until <= now) {
      this.buckets.delete(key);
      return false;
    }
    return b.count >= this.max;
  }
  recordFailure(key: string, now = Date.now()) {
    if (this.buckets.size >= 10000 && !this.buckets.has(key)) {
      this.pruneExpired(now);
      if (this.buckets.size >= 10000) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
    }
    const b = this.buckets.get(key);
    if (!b || b.until <= now) {
      this.buckets.set(key, { count: 1, until: now + this.windowMs });
      return 1;
    }
    b.count += 1;
    return b.count;
  }
  reset(key: string) {
    this.buckets.delete(key);
  }
}
export class ProviderUrlError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProviderUrlError';
  }
}

const FAKE_IP_CIDR = ipaddr.parseCIDR('198.18.0.0/15');

function isFakeIpAddress(ip: string): boolean {
  try {
    const a = ipaddr.process(ip);
    return a.kind() === 'ipv4' && a.match(FAKE_IP_CIDR);
  } catch {
    return false;
  }
}

const host = (url: URL) => url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
async function boundedLookup(hostname: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderUrlError('模型地址解析超时')), 5000);
      }),
    ]);
  } catch (err) {
    if (err instanceof ProviderUrlError) throw err;
    throw new ProviderUrlError('模型地址域名解析失败（请检查服务地址拼写或当前网络 DNS 设置）', {
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }
}
function publicIp(ip: string) {
  try {
    const a = ipaddr.process(ip);
    return a.range() === 'unicast' && (a.kind() === 'ipv4' || a.match(ipaddr.parse('2000::'), 3));
  } catch {
    return false;
  }
}
export async function checkProviderUrl(raw: string, admin = false) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProviderUrlError('无效的模型地址：请填写合法的 http(s):// 服务地址');
  }
  if (
    !(admin ? ['https:', 'http:'] : ['https:']).includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new ProviderUrlError(
      admin
        ? '模型地址协议或格式不安全：仅支持 http:// 或 https:// 服务地址，且不可包含账号密码、查询参数或锚点'
        : '模型地址协议或格式不安全：普通教师仅支持 https:// 服务地址，且不可包含账号密码、查询参数或锚点',
    );
  const h = host(u);
  if (
    !admin &&
    (h === 'localhost' ||
      h.endsWith('.localhost') ||
      h.endsWith('.local') ||
      (!h.includes('.') && !ipaddr.isValid(h)))
  )
    throw new ProviderUrlError(
      '禁止访问内网模型地址：普通教师不可接入 localhost 或局域网地址（本机服务请由管理员接入）',
    );
  const records = ipaddr.isValid(h)
    ? [{ address: h, family: ipaddr.parse(h).kind() === 'ipv4' ? 4 : 6 }]
    : await boundedLookup(h);
  if (!records.length) {
    throw new ProviderUrlError('模型地址域名解析失败（请检查服务地址拼写或当前网络 DNS 设置）');
  }
  const blocked = records.filter((r) => {
    const range = ipaddr.process(r.address).range();
    return (
      ['linkLocal', 'multicast', 'unspecified', 'broadcast', 'carrierGradeNat'].includes(range) ||
      (!admin && !publicIp(r.address))
    );
  });
  if (blocked.length > 0) {
    if (!admin && blocked.some((r) => isFakeIpAddress(r.address))) {
      throw new ProviderUrlError(
        '禁止访问非公网模型地址：域名解析到了本机代理虚拟网段（198.18.x.x / Fake-IP），请改由管理员接入，或将域名加入代理 fake-ip-filter 后重试',
      );
    }
    throw new ProviderUrlError(
      admin
        ? '禁止访问非公网模型地址：目标地址属于链路本地、组播或保留网段，无法接入'
        : '禁止访问非公网模型地址：目标域名指向内网或保留网段，普通教师账号无法接入',
    );
  }
  return { url: u, records };
}
/** Pin resolved addresses to this connection (no redirect or DNS re-resolution). */
export async function providerJSON(
  base: string,
  suffix: string,
  options: { admin: boolean; headers: Record<string, string>; body?: unknown; signal?: AbortSignal },
) {
  const { url, records } = await checkProviderUrl(base, options.admin);
  url.pathname = url.pathname.replace(/\/$/, '') + '/' + suffix;
  const agent = new Agent({
    connect: {
      lookup: (_host, opt, cb) => {
        if (opt.all) cb(null, records);
        else cb(null, records[0].address, records[0].family);
      },
    },
  });
  const timeout = AbortSignal.timeout(180000);
  try {
    const res = await request(url, {
      dispatcher: agent,
      method: options.body === undefined ? 'GET' : 'POST',
      headers: { ...options.headers, 'content-type': 'application/json' },
      body: JSON.stringify(options.body),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (res.statusCode >= 300) {
      res.body.on('error', () => {});
      res.body.destroy();
      throw Object.assign(new Error('Provider HTTP ' + res.statusCode), {
        status: res.statusCode >= 400 ? res.statusCode : 502,
      });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error('Provider response too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } finally {
    await agent.destroy();
  }
}

/** 为 Pi SDK 提供 SSRF 安全的流式 fetch：锁定已校验的 origin 与解析 IP，禁止跨源重定向 */
export async function createSafeFetch(base: string, admin: boolean) {
  const { url: allowedBase, records } = await checkProviderUrl(base, admin);
  const agent = new Agent({
    connect: {
      lookup: (_host, opt, cb) => {
        if (opt.all) cb(null, records);
        else cb(null, records[0].address, records[0].family);
      },
    },
  });
  const safeFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin !== allowedBase.origin) {
      throw new Error('禁止跨源访问未授权地址');
    }
    return undiciFetch(rawUrl, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: agent,
      redirect: 'error',
    }) as unknown as Promise<Response>;
  };
  return {
    fetch: safeFetch,
    close: () => agent.close(),
  };
}
