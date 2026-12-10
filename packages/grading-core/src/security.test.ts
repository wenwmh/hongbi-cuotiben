import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyGradingError } from '@hongbi/schema';

const mockLookup = vi.hoisted(() => vi.fn());

vi.mock('node:dns/promises', () => ({
  lookup: mockLookup,
}));

import { checkProviderUrl, ProviderUrlError } from './security.js';

describe('checkProviderUrl 安全校验与明晰报错', () => {
  beforeEach(() => {
    mockLookup.mockReset();
  });

  it('普通教师命中 Clash/Mihomo Fake-IP（198.18.0.0/15）时返回清晰中文提示并保留诊断关键词', async () => {
    await expect(checkProviderUrl('https://198.18.0.36/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('禁止访问非公网模型地址');
      expect(msg).toContain('198.18.x.x / Fake-IP');
      expect(msg).toContain('fake-ip-filter');
      expect(classifyGradingError(msg).category).toBe('network_connect');
      return true;
    });

    mockLookup.mockResolvedValueOnce([{ address: '198.18.0.36', family: 4 }]);
    await expect(checkProviderUrl('https://api.openai.com/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('禁止访问非公网模型地址');
      expect(msg).toContain('198.18.x.x / Fake-IP');
      return true;
    });

    // IPv4-mapped IPv6 同样识别为 Fake-IP
    mockLookup.mockResolvedValueOnce([{ address: '::ffff:198.18.1.9', family: 6 }]);
    await expect(checkProviderUrl('https://mapped.example.com/v1', false)).rejects.toThrow(
      /禁止访问非公网模型地址.*198\.18\.x\.x \/ Fake-IP/,
    );
  });

  it('管理员允许接入 198.18.0.36（Fake-IP）但不放开 linkLocal/multicast', async () => {
    const direct = await checkProviderUrl('https://198.18.0.36/v1', true);
    expect(direct.records).toEqual([{ address: '198.18.0.36', family: 4 }]);

    mockLookup.mockResolvedValueOnce([{ address: '198.18.0.36', family: 4 }]);
    const resolved = await checkProviderUrl('https://api.openai.com/v1', true);
    expect(resolved.records).toEqual([{ address: '198.18.0.36', family: 4 }]);

    await expect(checkProviderUrl('https://169.254.169.254/v1', true)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      expect((err as Error).message).toContain('禁止访问非公网模型地址');
      return true;
    });
  });

  it('普通教师拦截普通私网与本机地址，报错明晰且与 Fake-IP 区分', async () => {
    await expect(checkProviderUrl('https://192.168.1.1/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('禁止访问非公网模型地址');
      expect(msg).toContain('内网或保留网段');
      expect(msg).not.toContain('Fake-IP');
      expect(classifyGradingError(msg).category).toBe('network_connect');
      return true;
    });

    await expect(checkProviderUrl('https://localhost:8080/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('禁止访问内网模型地址');
      expect(msg).toContain('localhost');
      expect(classifyGradingError(msg).category).toBe('network_connect');
      return true;
    });
  });

  it('URL 语法无效、协议不安全与 DNS 解析失败均抛出受控 ProviderUrlError 且保留诊断归类', async () => {
    await expect(checkProviderUrl('not-a-valid-url', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('无效的模型地址');
      expect(classifyGradingError(msg).category).toBe('network_connect');
      return true;
    });

    await expect(checkProviderUrl('http://8.8.8.8/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const msg = (err as Error).message;
      expect(msg).toContain('模型地址协议或格式不安全');
      expect(msg).toContain('https://');
      expect(classifyGradingError(msg).category).toBe('network_connect');
      return true;
    });

    const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND no-such-host.invalid'), {
      code: 'ENOTFOUND',
    });
    mockLookup.mockRejectedValueOnce(dnsErr);
    await expect(checkProviderUrl('https://no-such-host.invalid/v1', false)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ProviderUrlError);
      const e = err as ProviderUrlError;
      expect(e.message).toContain('模型地址域名解析失败');
      expect(e.cause).toBe(dnsErr);
      expect(classifyGradingError(e.message).category).toBe('network_connect');
      return true;
    });
  });
});
