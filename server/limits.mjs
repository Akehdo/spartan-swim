import { createHash } from 'node:crypto';
import { one, pool, query } from './db.mjs';
import { fail } from './http.mjs';

/** IP посетителя. За nginx (TRUST_PROXY=true) — из X-Forwarded-For, иначе адрес соединения. */
export function clientIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress || 'unknown';
}

const keyOf = (scope, value) => `${scope}:${createHash('sha256').update(String(value)).digest('base64url')}`;

/** Счётчик в окне: увеличивает и возвращает текущее значение. */
export async function hit(scope, value, minutes, client = pool) {
  const row = await one(`INSERT INTO rate_limits(key, count, expires_at) VALUES ($1, 1, now() + make_interval(mins => $2))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.expires_at < now() THEN 1 ELSE rate_limits.count + 1 END,
      expires_at = CASE WHEN rate_limits.expires_at < now() THEN now() + make_interval(mins => $2) ELSE rate_limits.expires_at END
    RETURNING count`, [keyOf(scope, value), minutes], client);
  return row.count;
}

export async function current(scope, value) {
  const row = await one('SELECT count FROM rate_limits WHERE key = $1 AND expires_at > now()', [keyOf(scope, value)]);
  return row?.count ?? 0;
}

export async function reset(scope, value) {
  await query('DELETE FROM rate_limits WHERE key = $1', [keyOf(scope, value)]);
}

/** Не больше max событий за окно, иначе 429 с понятным текстом. */
export async function limit(scope, value, max, minutes, message, client) {
  if (await hit(scope, value, minutes, client) > max) fail(429, 'RATE_LIMIT', message);
}

export async function cleanupLimits() {
  await query('DELETE FROM rate_limits WHERE expires_at < now()');
}
