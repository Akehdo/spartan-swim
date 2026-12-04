/**
 * Журнал CRM в Telegram. Раз в минуту берёт новые записи audit_log и отправляет их одним сообщением.
 * Отметки посещений сворачиваются в строку на группу. Курсор двигается только после успешной
 * отправки, так что при сбое Telegram записи уйдут со следующей попытки.
 *
 * Чат: TELEGRAM_LOG_CHAT_ID, по умолчанию TELEGRAM_CHAT_ID (туда же, куда заявки).
 * TELEGRAM_LOG_CHAT_ID=off выключает журнал, заявки при этом приходят как раньше.
 */
import { one, pool, query } from './db.mjs';
import { sendTelegram } from './telegram.mjs';

const BATCH = 200;
const MAX_MESSAGE = 3800;

export function logChatId() {
  const chat = (process.env.TELEGRAM_LOG_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '').trim();
  return process.env.TELEGRAM_BOT_TOKEN && chat && chat !== 'off' ? chat : null;
}

const DAY = { mon: 'Пн', tue: 'Вт', wed: 'Ср', thu: 'Чт', fri: 'Пт', sat: 'Сб', sun: 'Вс' };
const METHOD = { cash: 'наличные', card: 'карта', kaspi: 'Kaspi', transfer: 'перевод', other: 'другое' };
const ROLE = { owner: 'владелец', admin: 'администратор', coach: 'тренер' };
const LEAD_STATUS = { new: 'Новая', contacted: 'Связались', converted: 'Оформлена', rejected: 'Отказ' };
const EVENT_STATUS = { new: 'Новая', confirmed: 'Подтверждена', rejected: 'Отклонена' };
const PARTICIPANT_STATUS = { active: 'активен', paused: 'пауза', left: 'ушёл' };
const PAYMENT_STATUS = { paid: 'оплачено', pending: 'ожидает оплаты', debt: 'задолженность', trial: 'пробное', free: 'бесплатно' };
const FIELD = {
  full_name: 'ФИО', birth_date: 'дата рождения', phone: 'телефон', parent_name: 'родитель', direction_id: 'направление',
  coach_id: 'тренер', group_id: 'группа', payment_status: 'оплата', status: 'статус', comment: 'комментарий',
};
const ENTITY = { group: 'Группа', coach: 'Тренер', user: 'Доступ в CRM', direction: 'Направление' };

const money = value => `${Number(value).toLocaleString('ru-RU')} ₸`;
const date = value => (/^\d{4}-\d{2}-\d{2}/.test(String(value)) ? String(value).slice(0, 10).split('-').reverse().join('.') : String(value ?? ''));
const time = value => new Date(value).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit' });
const quote = value => (value ? ` · «${String(value).slice(0, 200)}»` : '');
// Название группы уже содержит время («Взрослые 21:00»), к нему добавляем дни.
const groupLabel = g => {
  if (!g) return 'без группы';
  const days = (g.days || []).map(d => DAY[d] || d).join('/');
  return g.name ? `${g.name} · ${days}` : `${days} ${g.start_time}`;
};

function fieldChange(key, change, names) {
  const to = change?.to;
  if (key === 'status') return `статус → ${PARTICIPANT_STATUS[to] || to}`;
  if (key === 'payment_status') return `оплата → ${PAYMENT_STATUS[to] || to}`;
  if (key === 'group_id') return `группа → ${to ? groupLabel(names.groups.get(to)) : 'без группы'}`;
  if (key === 'coach_id') return `тренер → ${names.coaches.get(to) || to || '—'}`;
  return FIELD[key] || key;
}

/** Одна строка на запись журнала; null — запись не показываем. */
export function renderEntry(row, names) {
  const d = row.details || {};
  const who = row.user_name ? ` — ${row.user_name}` : '';
  const p = row.participant_name || d.full_name || 'участник';
  switch (row.action) {
    case 'participant.create': return `👤 Новый участник: ${p} · ${groupLabel(names.groups.get(d.group_id))}${d.lead_id ? ' (из заявки)' : ''}${who}`;
    case 'participant.update': return `✏️ ${p}: ${Object.entries(d).map(([k, c]) => fieldChange(k, c, names)).join(', ')}${who}`;
    case 'participant.delete': return `🗑 Удалён участник: ${d.full_name || p}${who}`;
    case 'payment.create': return `💰 Оплата ${money(d.amount)} (${METHOD[d.method] || d.method}) · ${p}${who}`;
    case 'subscription.create': return `🎫 Абонемент на ${d.lessons_total} занятий${d.price ? ` · ${money(d.price)}` : ''} · ${p} · с ${date(d.starts_on)}${who}`;
    case 'subscription.freeze': return `❄️ Заморозка ${date(d.starts_on)}–${date(d.ends_on)} · ${p}${quote(d.reason)}${who}`;
    case 'balance.adjust': return `⚠️ Ручная корректировка: ${d.kind === 'lessons' ? 'занятий в абонементе' : 'пройдено'} ${d.delta > 0 ? '+' : ''}${d.delta} · ${p}${quote(d.reason)}${who}`;
    case 'attendance.cancel': return `↩️ Отменено посещение ${date(d.date)} · ${p}${quote(d.reason)}${who}`;
    case 'lead.update': return `📨 Заявка ${row.lead_name || ''}: ${LEAD_STATUS[d.status] || d.status}${who}`;
    case 'event_registration.update': return `🏆 Регистрация на турнир ${row.event_name || ''}: ${EVENT_STATUS[d.status] || d.status}${who}`;
    case 'settings.update': return `⚙️ Настройки сайта: ${(d.keys || []).join(', ') || 'без изменений'}${who}`;
    case 'user.login': return `🔑 Вход в CRM: ${row.user_name || d.login} (${ROLE[row.user_role] || row.user_role || '—'})${d.ip ? ` · IP ${d.ip}` : ''}`;
    case 'user.login_blocked': return `🚫 Вход заблокирован на 15 минут: ${d.reason === 'ip' ? `IP ${d.ip}` : `логин «${d.login}»`} — много неверных паролей`;
    case 'import.google_sheets': return `📥 Импорт из Google Таблицы: заявок ${d.leads ?? 0}, турнир ${d.events ?? 0}, настроек ${d.settings ?? 0}`;
    default: {
      const [entity, op] = row.action.split('.');
      if (!ENTITY[entity]) return null;
      const name = d.name || d.login || row.entity_id;
      const extra = entity === 'user' && d.password_changed ? ' (смена пароля)' : entity === 'user' && d.active === false ? ' (отключён)' : '';
      return `🛠 ${ENTITY[entity]} ${op === 'create' ? 'создан(а)' : 'изменён(а)'}: ${name}${extra}${who}`;
    }
  }
}

/** Отметки «Пришёл» сворачиваются: кто, какая группа, какая дата → сколько. */
export function renderBatch(rows, names) {
  const lines = [];
  const marks = new Map();
  for (const row of rows) {
    if (row.action === 'attendance.add') {
      const d = row.details || {};
      if (d.over_limit || d.extra) {
        lines.push({ at: row.created_at, text: `⚠️ Посещение ${d.over_limit ? 'сверх абонемента' : 'повторно за ту же тренировку'}: ${row.participant_name || 'участник'} · ${date(d.date)}${row.user_name ? ` — ${row.user_name}` : ''}` });
      }
      const key = `${row.user_name}|${d.group_id}|${d.date}`;
      const mark = marks.get(key) || { at: row.created_at, user: row.user_name, group: d.group_id, date: d.date, count: 0 };
      mark.count++;
      marks.set(key, mark);
      continue;
    }
    const text = renderEntry(row, names);
    if (text) lines.push({ at: row.created_at, text });
  }
  for (const m of marks.values()) {
    lines.push({ at: m.at, text: `✅ Отмечено посещений: ${m.count} · ${groupLabel(names.groups.get(m.group))} · ${date(m.date)}${m.user ? ` — ${m.user}` : ''}` });
  }
  return lines.sort((a, b) => new Date(a.at) - new Date(b.at)).map(l => `${time(l.at)} ${l.text}`);
}

/** Строки → сообщения не длиннее лимита Telegram. */
export function chunk(lines, header = '📋 CRM · SPARTAN SWIM') {
  const messages = [];
  let current = header;
  for (const line of lines) {
    const next = `${current}\n${line}`;
    if (next.length > MAX_MESSAGE && current !== header) { messages.push(current); current = `${header}\n${line}`; }
    else current = next.slice(0, MAX_MESSAGE);
  }
  if (current !== header) messages.push(current);
  return messages;
}

async function loadNames() {
  const groups = new Map((await query('SELECT id, name, days, start_time FROM groups')).map(g => [g.id, g]));
  const coaches = new Map((await query('SELECT id, name FROM coaches')).map(c => [c.id, c.name]));
  return { groups, coaches };
}

/**
 * Отправляет новые записи журнала. Возвращает число отправленных сообщений.
 * Курсор хранится в notification_cursor и блокируется на время отправки: второй процесс подождёт.
 */
export async function flushCrmLog({ send = sendTelegram } = {}) {
  const chat = logChatId();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Первый запуск: начинаем с текущего конца журнала, старую историю не шлём.
    await client.query(`INSERT INTO notification_cursor(name, last_id) SELECT 'crm_log', coalesce(max(id), 0) FROM audit_log
      ON CONFLICT (name) DO NOTHING`);
    const cursor = await one(`SELECT last_id FROM notification_cursor WHERE name = 'crm_log' FOR UPDATE`, [], client);
    if (!chat) {
      // Журнал выключен: двигаем курсор, чтобы после включения не пришла вся накопившаяся история.
      await client.query(`UPDATE notification_cursor SET last_id = (SELECT coalesce(max(id), 0) FROM audit_log) WHERE name = 'crm_log'`);
      await client.query('COMMIT');
      return 0;
    }
    const rows = await query(`SELECT l.id, l.action, l.entity, l.entity_id, l.details, l.created_at,
        u.name AS user_name, u.role AS user_role, p.full_name AS participant_name,
        ld.participant_name AS lead_name, er.name AS event_name
      FROM audit_log l
      LEFT JOIN users u ON u.id = l.user_id
      LEFT JOIN participants p ON p.id = l.participant_id
      LEFT JOIN leads ld ON l.entity = 'lead' AND ld.id::text = l.entity_id
      LEFT JOIN event_registrations er ON l.entity = 'event_registration' AND er.id::text = l.entity_id
      WHERE l.id > $1 ORDER BY l.id LIMIT ${BATCH}`, [cursor.last_id], client);
    if (!rows.length) { await client.query('COMMIT'); return 0; }
    const messages = chunk(renderBatch(rows, await loadNames()));
    for (const text of messages) {
      if (!await send(text, fetch, chat)) throw new Error('Telegram не принял журнал CRM, повтор через минуту');
    }
    await client.query(`UPDATE notification_cursor SET last_id = $1 WHERE name = 'crm_log'`, [rows.at(-1).id]);
    await client.query('COMMIT');
    return messages.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
