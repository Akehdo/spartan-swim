import { createHash } from 'node:crypto';
import { one, query, tx } from './db.mjs';
import { fail } from './http.mjs';
import { notifyEvent, notifyLead } from './telegram.mjs';
import * as v from './validate.mjs';
import { ageGroupFor, ageOnDate, distanceGroups, leonidasCup, registrationOpen } from '../src/events-data.js';

export const PUBLIC_SETTING_KEYS = ['brandName', 'coachName', 'heroTitle', 'heroDescription', 'childrenTitle', 'childrenDescription', 'adultsTitle', 'adultsDescription', 'coachIntro', 'location', 'phone', 'whatsapp', 'instagram', 'childrenPrice', 'adultsPrice', 'contactNote'];
const EVENTS = { [leonidasCup.id]: leonidasCup };
const DISTANCE_IDS = distanceGroups.flatMap(group => group.items.map(item => item.id));

/** Группа в формате сайта (src/data.js): id, audience, days, start, end, level, active. */
export const publicGroup = row => ({ id: row.id, audience: row.audience, days: row.days, start: row.start_time, end: row.end_time, level: row.level, active: row.active, coachId: row.coach_id });
export const publicCoach = row => ({ id: row.id, name: row.name, role: row.role, image: row.image || '/images/medhat-coach.jpg', senior: row.senior, active: row.active });

export async function bootstrap() {
  const settings = Object.fromEntries((await query('SELECT key, value FROM settings WHERE key = ANY($1)', [PUBLIC_SETTING_KEYS])).map(row => [row.key, row.value.slice(0, 2000)]));
  const schedule = (await query('SELECT * FROM groups WHERE show_on_site ORDER BY sort, start_time, id')).map(publicGroup);
  const coaches = (await query('SELECT * FROM coaches WHERE show_on_site ORDER BY senior DESC, sort, name')).map(publicCoach);
  return { ok: true, settings, schedule, coaches };
}

async function throttle(client, phoneValue, scope) {
  const key = `${scope}:${createHash('sha256').update(phoneValue.replace(/\D/g, '')).digest('base64url')}`;
  const row = await one(`INSERT INTO rate_limits(key, count, expires_at) VALUES ($1, 1, now() + interval '1 hour')
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.expires_at < now() THEN 1 ELSE rate_limits.count + 1 END,
      expires_at = CASE WHEN rate_limits.expires_at < now() THEN now() + interval '1 hour' ELSE rate_limits.expires_at END
    RETURNING count`, [key], client);
  if (row.count > 6) fail(429, 'RATE_LIMIT', 'Вы уже отправили несколько заявок. Пожалуйста, подождите или свяжитесь с тренером.');
}

function requestId(value) {
  const id = v.text(value, 80, { field: 'Запрос' });
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) fail(400, 'INVALID_REQUEST', 'Обновите страницу и попробуйте снова.');
  return id;
}

/** Заявка с формы записи сайта → таблица leads (раздел «Заявки» в CRM). */
export async function register(input, notify = notifyLead) {
  if (input.website) fail(400, 'INVALID_REQUEST', 'Не удалось отправить заявку.');
  if (input.consent !== true) fail(400, 'CONSENT_REQUIRED', 'Нужно согласие на обработку данных заявки.');
  const name = v.text(input.name, 100, { field: 'Имя' });
  if (name.length < 2) fail(400, 'INVALID_NAME', 'Укажите ваше имя.');
  const phone = v.phone(input.phone);
  const participantName = v.text(input.participantName ?? '', 100, { field: 'Имя участника' });
  const groupId = v.text(input.groupId, 100, { field: 'Группа' });
  const reqId = requestId(input.requestId);
  if (input.experience !== 'beginner' && input.experience !== 'confident') fail(400, 'INVALID_EXPERIENCE', 'Выберите уровень подготовки.');
  const age = input.age === '' || input.age == null ? null : Number(input.age);
  if (age !== null && (!Number.isInteger(age) || age < 1 || age > 100)) fail(400, 'INVALID_AGE', 'Проверьте возраст участника.');

  const result = await tx(async client => {
    const existing = await one('SELECT id, telegram_status FROM leads WHERE request_id = $1', [reqId], client);
    if (existing) return { duplicate: true, id: existing.id, sent: existing.telegram_status === 'sent' };
    const group = await one('SELECT * FROM groups WHERE id = $1 AND show_on_site', [groupId], client);
    if (!group || !group.active) fail(409, 'GROUP_UNAVAILABLE', 'Эта группа больше недоступна. Выберите другое время.');
    if (group.level === 'master') fail(409, 'MASTER_CLOSED', 'В группу «Мастер» нет набора новичков. Выберите другую группу.');
    // Тренер закреплён за группой: посетитель его не выбирает, клиент сразу привязан к тренеру группы.
    const coach = group.coach_id ? await one('SELECT id FROM coaches WHERE id = $1 AND active', [group.coach_id], client) : null;
    if (!coach) fail(409, 'GROUP_UNAVAILABLE', 'У этой группы сейчас нет тренера. Выберите другое время или напишите нам.');
    if (group.audience === 'children' && (!participantName || age === null)) fail(400, 'CHILD_DETAILS_REQUIRED', 'Укажите имя и возраст ребёнка.');
    if (group.audience === 'children' && (age < 1 || age > 17)) fail(400, 'INVALID_AGE', 'Укажите возраст ребёнка от 1 до 17 лет.');
    await throttle(client, phone, 'registration');
    const row = await one(`INSERT INTO leads(request_id, name, phone, participant_name, age, experience, group_id, group_description, coach_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (request_id) DO NOTHING RETURNING id`,
    [reqId, name, phone, participantName || name, age, input.experience, group.id, v.describeGroup(group), coach.id], client);
    if (!row) return { duplicate: true, id: (await one('SELECT id FROM leads WHERE request_id = $1', [reqId], client)).id, sent: false };
    return { id: row.id };
  });
  if (result.duplicate) return { ok: true, registrationId: result.id, notificationSent: result.sent, duplicate: true };
  // Заявка уже сохранена; сбой Telegram не должен заставлять посетителя отправлять её повторно.
  const sent = await notify(result.id).catch(() => false);
  return { ok: true, registrationId: result.id, notificationSent: sent };
}

/** Регистрация на турнир (страница «События»). */
export async function registerEvent(input, { now = new Date(), notify = notifyEvent } = {}) {
  if (input.website) fail(400, 'INVALID_REQUEST', 'Не удалось отправить заявку.');
  if (input.consent !== true) fail(400, 'CONSENT_REQUIRED', 'Нужно согласие на обработку данных заявки.');
  const event = Object.hasOwn(EVENTS, input.eventId) ? EVENTS[input.eventId] : null;
  if (!event) fail(400, 'EVENT_UNAVAILABLE', 'Этот турнир недоступен для регистрации.');
  if (!registrationOpen(event, now)) fail(409, 'REGISTRATION_CLOSED', 'Онлайн-регистрация на турнир завершена. Свяжитесь с организаторами.');
  const name = v.text(input.name, 120, { field: 'Имя' });
  if (name.length < 5 || name.split(/\s+/).length < 2) fail(400, 'INVALID_NAME', 'Укажите фамилию и имя участника.');
  const phone = v.phone(input.phone);
  const reqId = requestId(input.requestId);
  if (input.gender !== 'male' && input.gender !== 'female') fail(400, 'INVALID_GENDER', 'Выберите зачёт: мужчины или женщины.');
  const birthDate = v.text(input.birthDate, 10, { field: 'Дата рождения' });
  const age = ageOnDate(birthDate, event.date);
  if (age === '' || age > 100) fail(400, 'INVALID_BIRTH_DATE', 'Проверьте дату рождения.');
  const group = ageGroupFor(age);
  if (!group) fail(400, 'AGE_NOT_ALLOWED', 'Турнир проводится среди взрослых: на день старта участнику должно быть 20 лет или больше.');
  if (!Array.isArray(input.distances) || !input.distances.length || input.distances.length > DISTANCE_IDS.length) fail(400, 'DISTANCES_REQUIRED', 'Выберите хотя бы одну дистанцию.');
  if (new Set(input.distances).size !== input.distances.length || input.distances.some(id => !DISTANCE_IDS.includes(id))) fail(400, 'INVALID_DISTANCE', 'Выберите дистанции из списка.');

  const result = await tx(async client => {
    const existing = await one('SELECT id, telegram_status FROM event_registrations WHERE request_id = $1', [reqId], client);
    if (existing) return { duplicate: true, id: existing.id, sent: existing.telegram_status === 'sent' };
    await throttle(client, phone, 'event');
    const row = await one(`INSERT INTO event_registrations(request_id, event_id, event_title, name, gender, birth_date, age_on_event_day, age_group, phone, distances)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [reqId, event.id, event.title, name, input.gender, birthDate, age, group.label.replace(' лет', ''), phone, input.distances], client);
    return { id: row.id };
  });
  if (result.duplicate) return { ok: true, registrationId: result.id, notificationSent: result.sent, duplicate: true };
  const sent = await notify(result.id).catch(() => false);
  return { ok: true, registrationId: result.id, notificationSent: sent };
}

export function mountPublic(router) {
  router.get('/api/public/bootstrap', async () => bootstrap());
  router.post('/api/public/register', async req => register(req.body));
  router.post('/api/public/event-register', async req => registerEvent(req.body));
}
