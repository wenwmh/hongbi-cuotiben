import type { Repositories } from '@hongbi/db';
import type { SecretBox } from '@hongbi/grading-core';
import type { ModelConfig } from '@hongbi/pi-grader';

export type ModelPurpose = 'grade' | 'paper' | 'helper' | 'embedding' | 'recheck';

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

export async function modelFor(
  db: Repositories,
  box: SecretBox,
  ownerId: string,
  id?: string | null,
  purpose: ModelPurpose = 'grade',
): Promise<ModelConfig | undefined> {
  const owner = await db.get('users', ownerId);
  if (!owner || owner.disabled) return;
  // 独立挑刺复核：优先采用用户配置的异构复核模型 recheckProviderId；若未配置或失效则平滑回退批次主审模型 → 用户默认模型
  if (purpose === 'recheck') {
    const candidates = [owner.prefs.recheckProviderId, id, owner.prefs.providerId];
    for (const pid of candidates) {
      const cfg = await loadAccessibleProvider(db, box, ownerId, pid);
      if (cfg) return cfg;
    }
    return;
  }
  const fromPurpose =
    purpose === 'paper'
      ? owner.prefs.paperProviderId
      : purpose === 'helper'
        ? owner.prefs.helperProviderId
        : purpose === 'embedding'
          ? owner.prefs.embeddingProviderId
          : undefined;
  const providerId = id ?? fromPurpose ?? owner.prefs.providerId;
  return loadAccessibleProvider(db, box, ownerId, providerId);
}
