import { describe, expect, it } from 'vitest';
import { LoginLimiter } from './security.js';

describe('LoginLimiter 教室防误封与失败计数限流器', () => {
  it('保持 take/check 向后兼容并在窗口过期后自动恢复', () => {
    const limiter = new LoginLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.take('k1', t0)).toBe(true);
    expect(limiter.check('k1', t0 + 100)).toBe(true);
    expect(limiter.take('k1', t0 + 200)).toBe(true);
    expect(limiter.take('k1', t0 + 300)).toBe(false);
    expect(limiter.check('k1', t0 + 60_001)).toBe(true);
  });

  it('支持 isBlocked / recordFailure / reset：正常登录不消耗失败配额，单号连续失败超限拦截，成功后清零', () => {
    const limiter = new LoginLimiter(8, 60_000);
    const t0 = 2_000_000;
    const key = 'ip:10.0.0.1:user:alice';

    expect(limiter.isBlocked(key, t0)).toBe(false);
    for (let i = 1; i <= 7; i++) {
      expect(limiter.recordFailure(key, t0 + i * 10)).toBe(i);
      expect(limiter.isBlocked(key, t0 + i * 10)).toBe(false);
    }
    expect(limiter.recordFailure(key, t0 + 100)).toBe(8);
    expect(limiter.isBlocked(key, t0 + 101)).toBe(true);

    // 窗口过期后自动解封（首次失败记录于 t0 + 10，until 为 t0 + 60_010）
    expect(limiter.isBlocked(key, t0 + 60_011)).toBe(false);

    // 失败 3 次后成功登录调用 reset 彻底清零
    limiter.recordFailure(key, t0 + 70_000);
    limiter.recordFailure(key, t0 + 70_010);
    limiter.recordFailure(key, t0 + 70_020);
    limiter.reset(key);
    expect(limiter.isBlocked(key, t0 + 70_030)).toBe(false);
    expect(limiter.recordFailure(key, t0 + 70_040)).toBe(1);
  });

  it('在桶数量达到上限时淘汰过期或最旧键，避免内存无限增长', () => {
    const limiter = new LoginLimiter(2, 1000);
    const t0 = 5_000_000;
    for (let i = 0; i < 10_000; i++) {
      limiter.recordFailure(`old-${i}`, t0);
    }
    // 窗口未过期时继续写入会淘汰最旧键，而不是丢失新失败计数
    expect(limiter.recordFailure('fresh-attacker', t0 + 10)).toBe(1);
    expect(limiter.recordFailure('fresh-attacker', t0 + 20)).toBe(2);
    expect(limiter.isBlocked('fresh-attacker', t0 + 30)).toBe(true);
  });
});
