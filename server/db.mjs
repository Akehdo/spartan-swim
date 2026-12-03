import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const root = path.resolve(import.meta.dirname, '..');
if (existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));

// DATE остаётся строкой YYYY-MM-DD: без сдвига часового пояса.
pg.types.setTypeParser(1082, value => value);
// numeric → число (суммы в тенге помещаются в double без потерь).
pg.types.setTypeParser(1700, value => Number(value));

export function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL не задан. Скопируйте .env.example в .env.');
  // current_date и сроки абонементов считаются по Кокшетау, независимо от настроек сервера БД.
  return new pg.Pool({ connectionString, max: 10, options: '-c timezone=Asia/Almaty' });
}

export const pool = createPool();

export async function query(text, params = [], client = pool) {
  return (await client.query(text, params)).rows;
}

export async function one(text, params = [], client = pool) {
  return (await client.query(text, params)).rows[0] ?? null;
}

export async function tx(fn, db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Применяет новые файлы server/migrations/*.sql по порядку, каждый в своей транзакции. */
export async function migrate(db = pool) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(row => row.name));
  const dir = path.join(import.meta.dirname, 'migrations');
  const applied = [];
  for (const name of (await readdir(dir)).filter(file => file.endsWith('.sql')).sort()) {
    if (done.has(name)) continue;
    const sql = await readFile(path.join(dir, name), 'utf8');
    await tx(async client => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
    }, db);
    applied.push(name);
  }
  return applied;
}

export async function audit(client, user, action, entity, entityId, details = {}, participantId = null) {
  await client.query(
    'INSERT INTO audit_log(user_id, action, entity, entity_id, participant_id, details) VALUES ($1,$2,$3,$4,$5,$6)',
    [user?.id ?? null, action, entity, entityId == null ? null : String(entityId), participantId, JSON.stringify(details)],
  );
}
