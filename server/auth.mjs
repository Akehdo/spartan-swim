import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { one, query } from './db.mjs';
import { fail, parseCookies } from './http.mjs';

const scrypt = promisify(scryptCb);
const SESSION_DAYS = 30;
export const COOKIE = 'spartan_session';

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, salt, key] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

export function validPassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 200;
}

const tokenHash = token => createHash('sha256').update(token).digest('hex');

function cookieHeader(value, maxAge) {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  await query(`INSERT INTO sessions(token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_DAYS} days')`, [tokenHash(token), userId]);
  await query('DELETE FROM sessions WHERE expires_at < now()');
  return cookieHeader(token, SESSION_DAYS * 86400);
}

export async function destroySession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)]);
  return cookieHeader('', 0);
}

export async function currentUser(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token || token.length > 100) return null;
  return one(`SELECT u.id, u.login, u.name, u.role, u.coach_id, u.can_view_finance
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [tokenHash(token)]);
}

/** Права по ТЗ: владелец — всё; администратор — участники и оплаты; тренер — свои группы. */
export const can = {
  manageSystem: user => user.role === 'owner',
  manageParticipants: user => user.role === 'owner' || user.role === 'admin',
  finance: user => user.role !== 'coach' || user.can_view_finance,
  seeAll: user => user.role !== 'coach',
  overrideLimits: user => user.role === 'owner',
};

export function requireAuth(req) {
  if (!req.user) fail(401, 'UNAUTHORIZED', 'Войдите в систему.');
}

export const requireRole = check => req => {
  requireAuth(req);
  if (!check(req.user)) fail(403, 'FORBIDDEN', 'Недостаточно прав для этого действия.');
};

/** Защита от CSRF: изменяющие запросы CRM принимаются только с этого же сайта. */
export function sameOrigin(req) {
  if (req.method === 'GET') return;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
    fail(403, 'BAD_ORIGIN', 'Запрос с другого сайта отклонён.');
  }
}
