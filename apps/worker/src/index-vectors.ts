import { pgFromEnv } from '@hongbi/db';
import { SecretBox } from '@hongbi/grading-core';
import { embedText } from '@hongbi/pi-grader';
import { modelFor } from './runtime.js';
import { indexEmbeddings } from './vectors.js';
const db = pgFromEnv();
const all = process.argv.includes('--all');
try {
  const box = new SecretBox(process.env.KEY_ENCRYPTION_KEY ?? '');
  const indexed = await indexEmbeddings(
    db,
    async (owner, text) => {
      const c = await modelFor(db, box, owner);
      if (!c) throw new Error('请先选择可用的模型接口');
      return embedText(c, text);
    },
    all,
  );
  console.log(JSON.stringify(indexed));
} finally {
  await db.close();
}
