import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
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
    const migrations = (await client.query<{ name: string }>('SELECT name FROM hongbi_migrations')).rows;
    if (migrations.some((m) => m.name !== '0000_v3'))
      throw new Error('v3 requires a fresh database; the old database has not been modified');
    if (!migrations.length) {
      await client.query(await readFile(new URL('../migrations/0000_v3.sql', import.meta.url), 'utf8'));
      await client.query("INSERT INTO hongbi_migrations VALUES ('0000_v3')");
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
