import { one, query } from './db.mjs';
import { whatsappNumber } from './validate.mjs';
import { distanceLabel } from '../src/events-data.js';

const configured = () => Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);

export async function sendTelegram(text, fetchImpl = fetch, chatId = process.env.TELEGRAM_CHAT_ID) {
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.json().catch(() => ({}));
    return response.ok && body.ok === true;
  } catch {
    // Не логируем URL (в нём токен) и персональные данные.
    return false;
  }
}

function leadText(lead) {
  return '🏊 Новая заявка · SPARTAN SWIM\n\n' +
    `Контакт: ${lead.name}\n` +
    `Телефон: ${lead.phone}\n` +
    `WhatsApp: https://wa.me/${whatsappNumber(lead.phone)}\n` +
    (lead.participant_name && lead.participant_name !== lead.name ? `Участник: ${lead.participant_name}${lead.age != null ? ` · ${lead.age} лет` : ''}\n` : '') +
    `Уровень: ${lead.experience === 'beginner' ? 'Начинающий' : 'Уверенно держится на воде'}\n` +
    `Группа: ${lead.group_description}\n` +
    `Тренер: ${lead.coach_name || 'не назначен'}`;
}

function eventText(row) {
  return `🏆 Регистрация на турнир · ${row.event_title}\n\n` +
    `Участник: ${row.name}\n` +
    `Зачёт: ${row.gender === 'male' ? 'мужчины' : 'женщины'} · ${row.age_group} (${row.age_on_event_day} лет на день старта)\n` +
    `Телефон: ${row.phone}\n` +
    `WhatsApp: https://wa.me/${whatsappNumber(row.phone)}\n` +
    `Дистанции: ${row.distances.map(distanceLabel).join('; ')}`;
}

/** Отправляет уведомление один раз: статус «sending» захватывается атомарно, второй процесс его не возьмёт. */
async function deliver(table, id, render) {
  if (!configured()) {
    await query(`UPDATE ${table} SET telegram_status = 'not_configured' WHERE id = $1 AND telegram_status <> 'sent'`, [id]);
    return false;
  }
  const row = await one(`UPDATE ${table} SET telegram_status = 'sending', telegram_attempts = telegram_attempts + 1
    WHERE id = $1 AND telegram_status NOT IN ('sent', 'sending') AND telegram_attempts < 5 RETURNING *`, [id]);
  if (!row) return false;
  const sent = await sendTelegram(await render(row));
  await query(`UPDATE ${table} SET telegram_status = $2 WHERE id = $1`, [id, sent ? 'sent' : 'error']);
  return sent;
}

export const notifyLead = id => deliver('leads', id, async row => {
  const coach = row.coach_id ? await one('SELECT name FROM coaches WHERE id = $1', [row.coach_id]) : null;
  return leadText({ ...row, coach_name: coach?.name });
});

export const notifyEvent = id => deliver('event_registrations', id, eventText);

/** Фоновый повтор, как триггер Apps Script: до 10 доставок за запуск. */
export async function retryNotifications() {
  if (!configured()) return;
  // Зависшие «sending» (процесс упал во время отправки) через 5 минут снова доступны.
  for (const table of ['leads', 'event_registrations']) {
    await query(`UPDATE ${table} SET telegram_status = 'error' WHERE telegram_status = 'sending' AND created_at < now() - interval '5 minutes'`);
  }
  const leads = await query(`SELECT id FROM leads WHERE telegram_status IN ('pending','error','not_configured') AND telegram_attempts < 5 ORDER BY created_at LIMIT 10`);
  for (const { id } of leads) await notifyLead(id);
  const events = await query(`SELECT id FROM event_registrations WHERE telegram_status IN ('pending','error','not_configured') AND telegram_attempts < 5 ORDER BY created_at LIMIT ${10 - leads.length}`);
  for (const { id } of events) await notifyEvent(id);
}
