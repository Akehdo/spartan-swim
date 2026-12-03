/**
 * Сброс пароля пользователя CRM, если его забыли:
 *   docker compose exec app node server/reset-password.mjs owner
 * Печатает новый случайный пароль и завершает все сессии этого пользователя.
 */
import { randomBytes } from 'node:crypto';
import { hashPassword } from './auth.mjs';
import { one, pool, query } from './db.mjs';

const login = String(process.argv[2] || '').toLowerCase();
try {
  if (!login) throw new Error('Укажите логин: node server/reset-password.mjs owner');
  const user = await one('SELECT id, name FROM users WHERE login = $1', [login]);
  if (!user) throw new Error(`Пользователь «${login}» не найден.`);
  const password = randomBytes(9).toString('base64url');
  await query('UPDATE users SET password_hash = $2, active = true WHERE id = $1', [user.id, await hashPassword(password)]);
  await query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  await query("INSERT INTO audit_log(action, entity, entity_id, details) VALUES ('user.password_reset', 'user', $1, '{\"via\":\"cli\"}')", [String(user.id)]);
  console.log(`Новый пароль для «${login}» (${user.name}): ${password}`);
  console.log('Смените его после входа: «Сменить пароль».');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
