import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const V3_MIGRATIONS = [
  '0000_v3',
  '0001_v3_provider_apis',
  '0002_v3_provider_thinking',
  '0003_v3_pr2_ux_and_search',
  '0004_v3_pr3a_prompt_templates',
  '0005_v3_pr3b_rubric_and_steps',
  '0006_v3_pr3c_solve_anchor_and_calibration',
  '0007_v3_pr3d_adversarial_recheck',
  '0008_upload_idempotency',
  '0009_mistake_figure_columns',
  '0010_submission_grading_runs',
  '0011_class_assignments',
  '0012_homework_reviews',
  '0013_question_result_figure_bbox',
  '0014_assignment_student_ai_hint',
] as const;
const ALLOWED_V3 = new Set<string>(V3_MIGRATIONS);

export function databaseConfig(env = process.env): pg.ClientConfig {
  if (env.DATABASE_URL) return { connectionString: env.DATABASE_URL };
  if (!env.PGHOST || !env.PGUSER || !env.PGDATABASE)
    throw new Error('Set DATABASE_URL or PGHOST/PGUSER/PGDATABASE (and PGPASSWORD as required)');
  return {
    host: env.PGHOST,
    port: Number(env.PGPORT ?? 5432),
    user: env.PGUSER,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
  };
}

export async function migrate(url: string | pg.ClientConfig) {
  const client = new pg.Client(typeof url === 'string' ? { connectionString: url } : url);
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(44221922)');
    await client.query('CREATE TABLE IF NOT EXISTS hongbi_migrations (name text PRIMARY KEY)');
    const applied = new Set(
      (await client.query<{ name: string }>('SELECT name FROM hongbi_migrations')).rows.map((m) => m.name),
    );
    for (const name of applied) {
      if (!ALLOWED_V3.has(name)) {
        throw new Error('v3 requires a fresh database; the old database has not been modified');
      }
    }
    for (const name of V3_MIGRATIONS) {
      if (applied.has(name)) continue;
      await client.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
      await client.query('INSERT INTO hongbi_migrations VALUES ($1)', [name]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  await migrate(databaseConfig());
}
