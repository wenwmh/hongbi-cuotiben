import type { Repositories } from '@hongbi/db';
import type { SecretBox } from '@hongbi/grading-core';
import type { ModelConfig } from '@hongbi/pi-grader';
import type { Entities, User } from '@hongbi/schema';

type StoredProvider = Entities['providers'];

export type ModelPurpose = 'grade' | 'paper' | 'helper' | 'embedding' | 'recheck';

export interface ModelForOptions {
  /** 允许在未命中显式/个人偏好模型时自动回退至全校 shared: true 共享引擎 */
  fallbackShared?: boolean;
}

function toModelConfig(p: StoredProvider, creator: User, box: SecretBox): ModelConfig {
  return {
    provider: p.id,
    model: p.model,
    api: p.api,
    baseUrl: p.baseUrl,
    key: box.open(p.encryptedKey, p.id),
    admin: creator.role === 'admin',
    inputCost: p.inputCost,
    outputCost: p.outputCost,
    embeddingModel: p.embeddingModel,
    thinking: p.thinking,
  };
}

async function loadAccessibleProvider(
  db: Repositories,
  box: SecretBox,
  ownerId: string,
  providerId: string | null | undefined,
): Promise<ModelConfig | undefined> {
  if (!providerId) return;
  const p = await db.get('providers', providerId);
  if (!p || (p.ownerId !== ownerId && !p.shared)) return;
  const creator = await db.get('users', p.ownerId);
  if (!creator || creator.disabled) return;
  return toModelConfig(p, creator, box);
}

async function loadFallbackSharedProvider(
  db: Repositories,
  box: SecretBox,
  purpose: ModelPurpose,
): Promise<ModelConfig | undefined> {
  const shared = await db.list('providers', { shared: true });
  if (!shared.length) return;
  const creatorCache = new Map<string, User | undefined>();
  const candidates: Array<{ provider: StoredProvider; creator: User }> = [];
  for (const p of shared) {
    if (!p.shared) continue;
    let creator = creatorCache.get(p.ownerId);
    if (!creatorCache.has(p.ownerId)) {
      creator = await db.get('users', p.ownerId);
      creatorCache.set(p.ownerId, creator);
    }
    if (!creator || creator.disabled) continue;
    candidates.push({ provider: p, creator });
  }
  candidates.sort((a, b) => {
    if (purpose === 'embedding') {
      const aHasEmbed = a.provider.embeddingModel ? 0 : 1;
      const bHasEmbed = b.provider.embeddingModel ? 0 : 1;
      if (aHasEmbed !== bHasEmbed) return aHasEmbed - bHasEmbed;
    }
    const aAdmin = a.creator.role === 'admin' ? 0 : 1;
    const bAdmin = b.creator.role === 'admin' ? 0 : 1;
    if (aAdmin !== bAdmin) return aAdmin - bAdmin;
    const timeDiff = b.provider.createdAt.localeCompare(a.provider.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.provider.id.localeCompare(b.provider.id);
  });
  for (const { provider, creator } of candidates) {
    try {
      return toModelConfig(provider, creator, box);
    } catch {
      // 跳过密钥损坏或无法解密的共享引擎，继续尝试下一个有效共享引擎
    }
  }
  return;
}

export async function modelFor(
  db: Repositories,
  box: SecretBox,
  ownerId: string,
  id?: string | null,
  purpose: ModelPurpose = 'grade',
  options?: ModelForOptions,
): Promise<ModelConfig | undefined> {
  const owner = await db.get('users', ownerId);
  if (!owner || owner.disabled) return;

  const rawCandidates: Array<string | null | undefined> =
    purpose === 'recheck'
      ? [owner.prefs.recheckProviderId, id, owner.prefs.providerId]
      : purpose === 'paper'
        ? [id, owner.prefs.paperProviderId, owner.prefs.providerId]
        : purpose === 'helper'
          ? [id, owner.prefs.helperProviderId, owner.prefs.providerId]
          : purpose === 'embedding'
            ? [id, owner.prefs.embeddingProviderId, owner.prefs.providerId]
            : [id, owner.prefs.providerId];

  const seen = new Set<string>();
  for (const pid of rawCandidates) {
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    try {
      const cfg = await loadAccessibleProvider(db, box, ownerId, pid);
      if (cfg) return cfg;
    } catch {
      // 候选引擎已删除、无权访问或凭据不可解密时平滑回退到下一候选，杜绝删除辅助引擎引发 409 死锁
    }
  }

  // 未命中显式/个人偏好引擎时，默认对全角色（student / teacher / admin）自动回退至有效全校 shared: true 共享引擎（优先管理员创建的最新共享引擎）
  if (options?.fallbackShared !== false) {
    return loadFallbackSharedProvider(db, box, purpose);
  }
  return;
}
