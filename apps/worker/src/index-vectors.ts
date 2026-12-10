import { pgFromEnv } from '@hongbi/db';
import { LOCAL_EMBEDDING_SPACE, localTextEmbedding1536, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { embedText } from '@hongbi/pi-grader';
import { modelFor } from './runtime.js';
import { indexEmbeddings } from './vectors.js';
const db = pgFromEnv();
const all = process.argv.includes('--all');
try {
  const box = new SecretBox(process.env.KEY_ENCRYPTION_KEY ?? '');
  const py = new PyToolsClient(process.env.PY_TOOLS_URL ?? 'http://127.0.0.1:8010');
  const indexed = await indexEmbeddings(
    db,
    async (owner, text) => {
      const user = await db.get('users', owner);
      const mode = user?.prefs.embeddingMode ?? 'auto';
      if (mode === 'off') throw new Error('账号已关闭向量索引');
      if (mode !== 'local') {
        const c = await modelFor(db, box, owner, user?.prefs.embeddingProviderId ?? null, 'embedding');
        if (c?.embeddingModel) {
          return {
            embedding: await embedText(c, text),
            space: `ext:${c.provider}:${c.embeddingModel}`,
          };
        }
        if (mode === 'provider') throw new Error('请先配置 Embedding 模型');
      }
      try {
        const res = await py.localEmbed(text);
        return { embedding: res.embedding, space: res.engine };
      } catch {
        return { embedding: localTextEmbedding1536(text), space: LOCAL_EMBEDDING_SPACE };
      }
    },
    all,
    async (owner) => {
      const user = await db.get('users', owner);
      const mode = user?.prefs.embeddingMode ?? 'auto';
      if (mode === 'off') return undefined;
      if (mode === 'local') return LOCAL_EMBEDDING_SPACE;
      const c = await modelFor(db, box, owner, user?.prefs.embeddingProviderId ?? null, 'embedding');
      if (c?.embeddingModel) return `ext:${c.provider}:${c.embeddingModel}`;
      return mode === 'provider' ? undefined : LOCAL_EMBEDDING_SPACE;
    },
  );
  console.log(JSON.stringify(indexed));
} finally {
  await db.close();
}
