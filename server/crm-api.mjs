import { audit, one, pool, query, tx } from './db.mjs';
import { can, createSession, currentUser, destroySession, hashPassword, requireAuth, requireRole, validPassword, verifyPassword } from './auth.mjs';
import { fail } from './http.mjs';
import { PUBLIC_SETTING_KEYS } from './public-api.mjs';
import * as v from './validate.mjs';
import { toCsv, parseCsv } from './csv.mjs';
import { clientIp, current, hit, reset } from './limits.mjs';

const PAYMENT_STATUSES = ['paid', 'pending', 'debt', 'trial', 'free'];
const PARTICIPANT_STATUSES = ['active', 'paused', 'left'];
const PAYMENT_METHODS = ['cash', 'card', 'kaspi', 'transfer', 'other'];
const LABELS = {
  payment: { paid: 'Оплачено', pending: 'Ожидает оплаты', debt: 'Задолженность', trial: 'Пробное занятие', free: 'Бесплатно' },
  status: { active: 'Активен', paused: 'Приостановлен', left: 'Ушёл' },
  method: { cash: 'Наличные', card: 'Карта', kaspi: 'Kaspi', transfer: 'Перевод', other: 'Другое' },
};

/* ---------- Видимость данных по ролям ---------- */

/** Тренер видит участников своих групп и закреплённых за ним лично. */
function participantScope(user, params, alias = 'p') {
  if (can.seeAll(user)) return 'true';
  params.push(user.coach_id ?? '');
  const n = params.length;
  return `(${alias}.coach_id = $${n} OR ${alias}.group_id IN (SELECT id FROM groups WHERE coach_id = $${n}))`;
}

function groupScope(user, params, alias = 'g') {
  if (can.seeAll(user)) return 'true';
  params.push(user.coach_id ?? '');
  return `${alias}.coach_id = $${params.length}`;
}

async function accessibleParticipant(client, user, id, { lock = false } = {}) {
  const params = [v.int(id, { field: 'Участник', min: 1 })];
  const row = await one(`SELECT p.* FROM participants p WHERE p.id = $1 AND ${participantScope(user, params)} ${lock ? 'FOR UPDATE OF p' : ''}`, params, client);
  if (!row) fail(404, 'NOT_FOUND', 'Участник не найден или недоступен.');
  return row;
}

async function accessibleGroup(client, user, id) {
  const params = [v.text(id, 100, { field: 'Группа', min: 1 })];
  const row = await one(`SELECT g.* FROM groups g WHERE g.id = $1 AND ${groupScope(user, params)}`, params, client);
  if (!row) fail(404, 'NOT_FOUND', 'Группа не найдена или недоступна.');
  return row;
}

/* ---------- Участники ---------- */

const PARTICIPANT_SELECT = `
  SELECT p.id, p.full_name, p.birth_date, p.phone, p.parent_name, p.direction_id, d.name AS direction_name,
         p.coach_id, c.name AS coach_name, p.group_id, g.name AS group_name, g.audience, g.days, g.start_time, g.end_time,
         p.payment_status, p.status, p.comment, p.created_at, p.updated_at,
         CASE WHEN p.birth_date IS NULL THEN NULL ELSE date_part('year', age(current_date, p.birth_date))::int END AS age,
         b.subscription_id, b.lessons_total, b.lessons_used, b.lessons_left, b.starts_on, b.ends_on, b.price, b.frozen_until,
         lp.paid_on AS last_paid_on, lp.amount AS last_paid_amount
  FROM participants p
  LEFT JOIN directions d ON d.id = p.direction_id
  LEFT JOIN coaches c ON c.id = p.coach_id
  LEFT JOIN groups g ON g.id = p.group_id
  LEFT JOIN participant_balance b ON b.participant_id = p.id
  LEFT JOIN LATERAL (SELECT paid_on, amount FROM payments WHERE participant_id = p.id ORDER BY paid_on DESC, id DESC LIMIT 1) lp ON true`;

function shapeParticipant(row, user) {
  const out = { ...row, has_subscription: row.subscription_id != null };
  if (!can.finance(user)) { delete out.price; delete out.last_paid_amount; }
  return out;
}

async function listParticipants(user, filters) {
  const params = [];
  const where = [participantScope(user, params)];
  const add = (sql, value) => { params.push(value); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (filters.q) {
    const q = String(filters.q).trim().slice(0, 100);
    const digits = q.replace(/\D/g, '');
    params.push(`%${q.toLowerCase()}%`);
    const nameParam = params.length;
    if (digits.length >= 3) {
      params.push(`%${digits}%`);
      where.push(`(lower(p.full_name) LIKE $${nameParam} OR lower(p.parent_name) LIKE $${nameParam} OR regexp_replace(p.phone, '\\D', '', 'g') LIKE $${params.length})`);
    } else where.push(`(lower(p.full_name) LIKE $${nameParam} OR lower(p.parent_name) LIKE $${nameParam})`);
  }
  if (filters.coach) add('(p.coach_id = ? OR g.coach_id = ?)', filters.coach);
  if (filters.group) add('p.group_id = ?', filters.group);
  if (filters.direction) add('p.direction_id = ?', Number(filters.direction) || 0);
  if (filters.payment && PAYMENT_STATUSES.includes(filters.payment)) add('p.payment_status = ?', filters.payment);
  if (filters.status && PARTICIPANT_STATUSES.includes(filters.status)) add('p.status = ?', filters.status);
  else if (filters.status !== 'all') where.push("p.status <> 'left'");
  if (filters.balance === '0') where.push('b.subscription_id IS NOT NULL AND b.lessons_left <= 0');
  if (filters.balance === 'low') where.push('b.lessons_left BETWEEN 1 AND 2');
  if (filters.balance === 'ok') where.push('b.lessons_left >= 3');
  if (filters.balance === 'none') where.push('b.subscription_id IS NULL');
  if (filters.expiring) where.push("b.ends_on IS NOT NULL AND b.ends_on <= current_date + 7");
  const rows = await query(`${PARTICIPANT_SELECT} WHERE ${where.join(' AND ')} ORDER BY p.full_name LIMIT 2000`, params);
  return rows.map(row => shapeParticipant(row, user));
}

async function getParticipantRow(client, user, id) {
  const params = [id];
  const row = await one(`${PARTICIPANT_SELECT} WHERE p.id = $1 AND ${participantScope(user, params)}`, params, client);
  if (!row) fail(404, 'NOT_FOUND', 'Участник не найден или недоступен.');
  return shapeParticipant(row, user);
}

async function participantCard(user, id) {
  const participant = await getParticipantRow(undefined, user, v.int(id, { min: 1 }));
  const subscriptions = await query(`SELECT s.*,
      (SELECT count(*)::int FROM attendance a WHERE a.subscription_id = s.id AND a.cancelled_at IS NULL) AS attended,
      coalesce((SELECT sum(delta) FROM adjustments WHERE subscription_id = s.id AND kind = 'lessons'), 0)::int AS lessons_adjust,
      coalesce((SELECT sum(delta) FROM adjustments WHERE subscription_id = s.id AND kind = 'used'), 0)::int AS used_adjust,
      coalesce((SELECT json_agg(f ORDER BY f.starts_on) FROM freezes f WHERE f.subscription_id = s.id), '[]') AS freezes
    FROM subscriptions s WHERE s.participant_id = $1 ORDER BY s.starts_on DESC, s.id DESC`, [participant.id]);
  const attendance = await query(`SELECT a.id, a.session_date, a.group_id, g.name AS group_name, g.start_time, a.extra, a.over_limit,
      a.created_at, cu.name AS created_by_name, a.cancelled_at, xu.name AS cancelled_by_name, a.cancel_reason, a.subscription_id
    FROM attendance a LEFT JOIN groups g ON g.id = a.group_id
    LEFT JOIN users cu ON cu.id = a.created_by LEFT JOIN users xu ON xu.id = a.cancelled_by
    WHERE a.participant_id = $1 ORDER BY a.session_date DESC, a.id DESC LIMIT 300`, [participant.id]);
  const payments = can.finance(user) ? await query(`SELECT pay.*, u.name AS created_by_name FROM payments pay
    LEFT JOIN users u ON u.id = pay.created_by WHERE pay.participant_id = $1 ORDER BY pay.paid_on DESC, pay.id DESC`, [participant.id]) : null;
  const history = await query(`SELECT l.id, l.action, l.details, l.created_at, u.name AS user_name FROM audit_log l
    LEFT JOIN users u ON u.id = l.user_id WHERE l.participant_id = $1 ORDER BY l.created_at DESC, l.id DESC LIMIT 200`, [participant.id]);
  if (!can.finance(user)) subscriptions.forEach(sub => { delete sub.price; });
  return { participant, subscriptions, attendance, payments, history };
}

async function participantInput(client, body, { partial = false } = {}) {
  const out = {};
  const has = key => !partial || Object.hasOwn(body, key);
  if (has('full_name')) out.full_name = v.text(body.full_name, 150, { field: 'ФИО', min: 2 });
  if (has('birth_date')) out.birth_date = v.date(body.birth_date, { field: 'Дата рождения', optional: true });
  if (has('phone')) out.phone = v.phone(body.phone ?? '', { optional: true });
  if (has('parent_name')) out.parent_name = v.text(body.parent_name ?? '', 150, { field: 'Родитель' });
  if (has('comment')) out.comment = v.text(body.comment ?? '', 3000, { field: 'Комментарий' });
  if (has('payment_status')) out.payment_status = v.oneOf(body.payment_status ?? 'pending', PAYMENT_STATUSES, 'Статус оплаты');
  if (has('status')) out.status = v.oneOf(body.status ?? 'active', PARTICIPANT_STATUSES, 'Статус участника');
  if (has('direction_id')) {
    out.direction_id = body.direction_id ? v.int(body.direction_id, { field: 'Направление', min: 1 }) : null;
    if (out.direction_id && !await one('SELECT 1 FROM directions WHERE id = $1', [out.direction_id], client)) fail(400, 'INVALID_DIRECTION', 'Выберите направление из списка.');
  }
  if (has('coach_id')) {
    out.coach_id = body.coach_id || null;
    if (out.coach_id && !await one('SELECT 1 FROM coaches WHERE id = $1', [out.coach_id], client)) fail(400, 'INVALID_COACH', 'Выберите тренера из списка.');
  }
  if (has('group_id')) {
    out.group_id = body.group_id || null;
    if (out.group_id) {
      const group = await one('SELECT * FROM groups WHERE id = $1', [out.group_id], client);
      if (!group) fail(400, 'INVALID_GROUP', 'Выберите группу из списка.');
      // Тренер и направление по умолчанию берутся из группы.
      if (!out.coach_id && group.coach_id && !partial) out.coach_id = group.coach_id;
      if (!out.direction_id && group.direction_id && !partial) out.direction_id = group.direction_id;
    }
  }
  return out;
}

async function subscriptionInput(body) {
  const lessons = v.int(body.lessons_total, { field: 'Всего занятий', min: 1, max: 500 });
  const startsOn = v.date(body.starts_on || v.today(), { field: 'Дата начала' });
  const endsOn = v.date(body.ends_on, { field: 'Дата окончания', optional: true });
  if (endsOn && endsOn < startsOn) fail(400, 'INVALID_DATE', 'Дата окончания раньше даты начала.');
  return { lessons_total: lessons, price: v.money(body.price, { field: 'Цена', optional: true }), starts_on: startsOn, ends_on: endsOn, comment: v.text(body.comment ?? '', 500, { field: 'Комментарий' }) };
}

async function insertSubscription(client, user, participantId, sub, { payment = null } = {}) {
  const row = await one(`INSERT INTO subscriptions(participant_id, lessons_total, price, starts_on, ends_on, comment, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [participantId, sub.lessons_total, sub.price, sub.starts_on, sub.ends_on, sub.comment, user.id], client);
  await audit(client, user, 'subscription.create', 'subscription', row.id, { lessons_total: sub.lessons_total, price: sub.price, starts_on: sub.starts_on, ends_on: sub.ends_on }, participantId);
  if (payment) await insertPayment(client, user, { participant_id: participantId, subscription_id: row.id, ...payment });
  return row;
}

async function insertPayment(client, user, pay) {
  const row = await one(`INSERT INTO payments(participant_id, subscription_id, amount, paid_on, method, comment, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [pay.participant_id, pay.subscription_id ?? null, pay.amount, pay.paid_on, pay.method, pay.comment ?? '', user.id], client);
  await client.query("UPDATE participants SET payment_status = 'paid', updated_at = now() WHERE id = $1 AND payment_status IN ('pending','debt')", [pay.participant_id]);
  await audit(client, user, 'payment.create', 'payment', row.id, { amount: pay.amount, paid_on: pay.paid_on, method: pay.method }, pay.participant_id);
  return row;
}

function paymentInput(body) {
  return {
    amount: (() => { const amount = v.money(body.amount, { field: 'Сумма' }); if (amount <= 0) fail(400, 'INVALID_FIELD', 'Сумма: больше нуля.'); return amount; })(),
    paid_on: v.date(body.paid_on || v.today(), { field: 'Дата оплаты' }),
    method: v.oneOf(body.method || 'cash', PAYMENT_METHODS, 'Способ оплаты'),
    comment: v.text(body.comment ?? '', 500, { field: 'Комментарий' }),
  };
}

async function createParticipant(user, body, { leadId = null } = {}) {
  return tx(async client => {
    const data = await participantInput(client, body);
    if (!data.coach_id) fail(400, 'COACH_REQUIRED', 'Клиент должен быть закреплён за тренером: выберите группу с тренером или тренера.');
    const row = await one(`INSERT INTO participants(full_name, birth_date, phone, parent_name, direction_id, coach_id, group_id, payment_status, status, comment)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [data.full_name, data.birth_date, data.phone, data.parent_name, data.direction_id, data.coach_id, data.group_id, data.payment_status, data.status, data.comment], client);
    await audit(client, user, 'participant.create', 'participant', row.id, { full_name: data.full_name, group_id: data.group_id, lead_id: leadId }, row.id);
    if (body.subscription?.lessons_total) {
      const sub = await subscriptionInput(body.subscription);
      const payment = body.subscription.paid && sub.price > 0 && can.finance(user) ? { amount: sub.price, paid_on: v.today(), method: v.oneOf(body.subscription.method || 'cash', PAYMENT_METHODS, 'Способ оплаты') } : null;
      await insertSubscription(client, user, row.id, sub, { payment });
    }
    if (leadId) {
      const lead = await one("UPDATE leads SET status = 'converted', participant_id = $2 WHERE id = $1 AND status <> 'converted' RETURNING id", [leadId, row.id], client);
      if (!lead) fail(409, 'LEAD_CONVERTED', 'Эта заявка уже оформлена.');
    }
    return getParticipantRow(client, user, row.id);
  });
}

async function updateParticipant(user, id, body) {
  return tx(async client => {
    const current = await accessibleParticipant(client, user, id, { lock: true });
    // Тренер может дописывать комментарий своим участникам; остальное — владелец/администратор.
    const allowed = can.manageParticipants(user) ? body : { comment: body.comment };
    const data = await participantInput(client, allowed, { partial: true });
    // При переводе в другую группу без явного тренера клиент переходит к тренеру новой группы.
    if (data.group_id && data.group_id !== current.group_id && !Object.hasOwn(allowed, 'coach_id')) {
      data.coach_id = (await one('SELECT coach_id FROM groups WHERE id = $1', [data.group_id], client))?.coach_id ?? current.coach_id;
    }
    if (Object.hasOwn(data, 'coach_id') && !data.coach_id) {
      const finalGroup = Object.hasOwn(data, 'group_id') ? data.group_id : current.group_id;
      const groupCoach = finalGroup ? (await one('SELECT coach_id FROM groups WHERE id = $1', [finalGroup], client))?.coach_id : null;
      if (!groupCoach) fail(400, 'COACH_REQUIRED', 'Клиент должен быть закреплён за тренером.');
      data.coach_id = groupCoach;
    }
    const changes = Object.entries(data).filter(([key, value]) => String(current[key] ?? '') !== String(value ?? ''));
    if (!changes.length) return getParticipantRow(client, user, current.id);
    const sets = changes.map(([key], index) => `${key} = $${index + 2}`);
    await client.query(`UPDATE participants SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [current.id, ...changes.map(([, value]) => value)]);
    await audit(client, user, 'participant.update', 'participant', current.id,
      Object.fromEntries(changes.map(([key, value]) => [key, { from: current[key], to: value }])), current.id);
    return getParticipantRow(client, user, current.id);
  });
}

/* ---------- Посещаемость: «+» и «−» ---------- */

async function markAttendance(user, participantId, body) {
  return tx(async client => {
    const participant = await accessibleParticipant(client, user, participantId, { lock: true });
    const sessionDate = v.date(body.date || v.today(), { field: 'Дата тренировки' });
    if (sessionDate > v.today()) fail(400, 'FUTURE_DATE', 'Нельзя отметить тренировку в будущем.');
    const groupId = body.group_id || participant.group_id || null;
    if (body.group_id && body.group_id !== participant.group_id) await accessibleGroup(client, user, body.group_id);
    if (participant.status === 'left') fail(409, 'PARTICIPANT_LEFT', 'Участник в архиве («Ушёл»). Верните статус «Активен», чтобы отметить посещение.');
    // Списываем с абонемента, действовавшего в день тренировки: отметка задним числом после
    // продления уходит в старый абонемент, а не в новый.
    const balance = await one(`SELECT s.id AS subscription_id, s.ends_on,
        (s.lessons_total + coalesce((SELECT sum(delta) FROM adjustments WHERE subscription_id = s.id AND kind = 'lessons'), 0)
        - (SELECT count(*) FROM attendance WHERE subscription_id = s.id AND cancelled_at IS NULL)
        - coalesce((SELECT sum(delta) FROM adjustments WHERE subscription_id = s.id AND kind = 'used'), 0))::int AS lessons_left
      FROM subscriptions s WHERE s.participant_id = $1
      -- Начавшийся к дате тренировки — самый поздний; если дата раньше всех абонементов (дозапись
      -- прошлых занятий после переноса базы) — самый первый.
      ORDER BY (s.starts_on <= $2) DESC, CASE WHEN s.starts_on <= $2 THEN s.starts_on END DESC, s.starts_on, s.id DESC LIMIT 1`, [participant.id, sessionDate], client);
    const subscriptionId = balance?.subscription_id ?? null;
    const confirm = body.confirm === true;

    if (subscriptionId) {
      const frozen = await one('SELECT * FROM freezes WHERE subscription_id = $1 AND $2::date BETWEEN starts_on AND ends_on', [subscriptionId, sessionDate], client);
      if (frozen) fail(409, 'FROZEN', `Абонемент заморожен с ${frozen.starts_on} по ${frozen.ends_on}: посещения в этот период не списываются.`);
    }
    const duplicate = await one(`SELECT id FROM attendance WHERE participant_id = $1 AND coalesce(group_id, '') = coalesce($2, '') AND session_date = $3 AND cancelled_at IS NULL`, [participant.id, groupId, sessionDate], client);
    if (duplicate && !(confirm && body.extra === true && can.overrideLimits(user))) {
      fail(409, 'DUPLICATE', 'Посещение за эту тренировку уже отмечено. Второе списание возможно только с подтверждением владельца.', { needsOwner: !can.overrideLimits(user), canConfirm: can.overrideLimits(user), confirmKind: 'extra' });
    }
    const exempt = !subscriptionId && ['trial', 'free'].includes(participant.payment_status);
    let overLimit = false;
    if (!exempt) {
      if (!subscriptionId || balance.lessons_left <= 0) {
        const message = subscriptionId ? 'Занятия по абонементу закончились (осталось 0).' : 'У участника нет абонемента.';
        if (!can.overrideLimits(user)) fail(409, 'NO_LESSONS', `${message} Списание без оплаты подтверждает владелец.`, { needsOwner: true });
        if (!confirm) fail(409, 'NO_LESSONS', `${message} Всё равно отметить посещение?`, { canConfirm: true, confirmKind: 'limit' });
        overLimit = true;
      }
      if (balance?.ends_on && balance.ends_on < sessionDate && !confirm) {
        fail(409, 'EXPIRED', `Срок абонемента истёк ${balance.ends_on}. Всё равно отметить?`, { canConfirm: true, confirmKind: 'expired' });
      }
    }
    const row = await one(`INSERT INTO attendance(participant_id, subscription_id, group_id, session_date, extra, over_limit, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [participant.id, subscriptionId, groupId, sessionDate, Boolean(duplicate), overLimit, user.id], client);
    await audit(client, user, 'attendance.add', 'attendance', row.id, { date: sessionDate, group_id: groupId, over_limit: overLimit, extra: Boolean(duplicate) }, participant.id);
    if (overLimit && participant.payment_status === 'paid') {
      await client.query("UPDATE participants SET payment_status = 'debt', updated_at = now() WHERE id = $1", [participant.id]);
    }
    return { attendanceId: row.id, participant: await getParticipantRow(client, user, participant.id) };
  });
}

async function cancelAttendanceRow(client, user, row, reason) {
  const updated = await one(`UPDATE attendance SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3
    WHERE id = $1 AND cancelled_at IS NULL RETURNING *`, [row.id, user.id, reason || null], client);
  if (!updated) fail(409, 'ALREADY_CANCELLED', 'Эта отметка уже отменена.');
  await audit(client, user, 'attendance.cancel', 'attendance', row.id, { date: row.session_date, group_id: row.group_id, reason }, row.participant_id);
}

/** «−»: отменяет отметку за указанную дату, а без даты — последнюю. Ниже нуля не уходит. */
async function unmarkAttendance(user, participantId, body) {
  return tx(async client => {
    const participant = await accessibleParticipant(client, user, participantId, { lock: true });
    const reason = v.text(body.reason ?? '', 300, { field: 'Причина' });
    const params = [participant.id];
    let filter = '';
    if (body.date) { params.push(v.date(body.date)); filter += ` AND session_date = $${params.length}`; }
    if (body.group_id) { params.push(String(body.group_id)); filter += ` AND group_id = $${params.length}`; }
    const balance = await one('SELECT subscription_id FROM participant_balance WHERE participant_id = $1', [participant.id], client);
    if (!body.date && balance?.subscription_id) { params.push(balance.subscription_id); filter += ` AND subscription_id = $${params.length}`; }
    const row = await one(`SELECT * FROM attendance WHERE participant_id = $1 AND cancelled_at IS NULL ${filter} ORDER BY session_date DESC, id DESC LIMIT 1`, params, client);
    if (!row) fail(409, 'NOTHING_TO_CANCEL', body.date ? 'За эту тренировку отметки нет.' : 'Отменять нечего: пройдено 0 занятий.');
    // Тренер отменяет только свои отметки за последние 7 дней; старые правки — владелец/администратор.
    if (!can.manageParticipants(user) && (row.created_by !== user.id || row.session_date < shiftDate(v.today(), -7))) {
      fail(403, 'FORBIDDEN', 'Эту отметку может отменить только владелец или администратор.');
    }
    await cancelAttendanceRow(client, user, row, reason);
    return { cancelledId: row.id, participant: await getParticipantRow(client, user, participant.id) };
  });
}

function shiftDate(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function adjust(user, participantId, body) {
  return tx(async client => {
    const participant = await accessibleParticipant(client, user, participantId, { lock: true });
    const balance = await one('SELECT * FROM participant_balance WHERE participant_id = $1', [participant.id], client);
    if (!balance?.subscription_id) fail(409, 'NO_SUBSCRIPTION', 'Сначала оформите абонемент.');
    const kind = v.oneOf(body.kind, ['lessons', 'used'], 'Тип корректировки');
    const delta = v.int(body.delta, { field: 'Изменение', min: -500, max: 500 });
    if (!delta) fail(400, 'INVALID_FIELD', 'Изменение не может быть 0.');
    const reason = v.text(body.reason, 300, { field: 'Причина', min: 2 });
    if (kind === 'used' && balance.lessons_used + delta < 0) fail(409, 'BELOW_ZERO', 'Пройдено не может стать меньше 0.');
    if (kind === 'lessons' && balance.lessons_total + delta < 0) fail(409, 'BELOW_ZERO', 'Всего занятий не может стать меньше 0.');
    const row = await one('INSERT INTO adjustments(subscription_id, kind, delta, reason, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [balance.subscription_id, kind, delta, reason, user.id], client);
    await audit(client, user, 'balance.adjust', 'adjustment', row.id, { kind, delta, reason }, participant.id);
    return getParticipantRow(client, user, participant.id);
  });
}

/* ---------- Группы ---------- */

async function listGroups(user) {
  const params = [];
  return query(`SELECT g.*, c.name AS coach_name, d.name AS direction_name,
      (SELECT count(*)::int FROM participants p WHERE p.group_id = g.id AND p.status = 'active') AS members,
      (SELECT count(*)::int FROM participants p WHERE p.group_id = g.id AND p.status = 'paused') AS paused
    FROM groups g LEFT JOIN coaches c ON c.id = g.coach_id LEFT JOIN directions d ON d.id = g.direction_id
    WHERE ${groupScope(user, params)} ORDER BY g.audience, g.days[1], g.start_time, g.id`, params);
}

async function roster(user, groupId, dateValue) {
  const group = await accessibleGroup(undefined, user, groupId);
  const sessionDate = v.date(dateValue || v.today());
  const rows = await query(`${PARTICIPANT_SELECT.replace('lp.amount AS last_paid_amount', `lp.amount AS last_paid_amount,
      (SELECT a.id FROM attendance a WHERE a.participant_id = p.id AND a.group_id = g.id AND a.session_date = $2 AND a.cancelled_at IS NULL ORDER BY a.id DESC LIMIT 1) AS attended_id`)}
    WHERE p.group_id = $1 AND p.status <> 'left' ORDER BY p.status, p.full_name`, [group.id, sessionDate]);
  return { group, date: sessionDate, participants: rows.map(row => shapeParticipant(row, user)) };
}

async function groupInput(client, body, { partial = false } = {}) {
  const out = {};
  const has = key => !partial || Object.hasOwn(body, key);
  if (!partial) out.id = v.slug(body.id, 'ID группы');
  if (has('name')) out.name = v.text(body.name ?? '', 120, { field: 'Название' });
  if (has('audience')) out.audience = v.oneOf(body.audience, ['children', 'adults'], 'Аудитория');
  if (has('days')) out.days = v.days(body.days);
  if (has('start_time')) out.start_time = v.time(body.start_time, 'Начало');
  if (has('end_time')) out.end_time = v.time(body.end_time, 'Окончание');
  if (has('level')) out.level = v.oneOf(body.level ?? 'all', ['all', 'master', 'individual'], 'Уровень');
  if (has('capacity')) out.capacity = v.int(body.capacity, { field: 'Лимит мест', min: 1, max: 500, optional: true });
  if (has('active')) out.active = body.active !== false;
  if (has('show_on_site')) out.show_on_site = body.show_on_site !== false;
  if (has('sort')) out.sort = v.int(body.sort ?? 0, { field: 'Порядок', min: -10000, max: 10000 });
  if (has('coach_id')) {
    out.coach_id = body.coach_id || null;
    if (out.coach_id && !await one('SELECT 1 FROM coaches WHERE id = $1', [out.coach_id], client)) fail(400, 'INVALID_COACH', 'Выберите тренера из списка.');
  }
  if (has('direction_id')) out.direction_id = body.direction_id ? v.int(body.direction_id, { min: 1 }) : null;
  // Каждая группа закреплена за тренером: от неё тренер переходит к записавшимся клиентам.
  if (has('coach_id') && !out.coach_id) fail(400, 'COACH_REQUIRED', 'Выберите тренера группы.');
  if (out.start_time && out.end_time && out.end_time <= out.start_time) fail(400, 'INVALID_TIME', 'Окончание должно быть позже начала.');
  return out;
}

const auditSafe = ({ password_hash, ...data }) => (password_hash ? { ...data, password_changed: true } : data);

async function upsert(client, user, table, id, data, entity) {
  const keys = Object.keys(data);
  if (id === undefined) {
    const row = await one(`INSERT INTO ${table}(${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, Object.values(data), client)
      .catch(error => { if (error.code === '23505') fail(409, 'EXISTS', 'Запись с таким ID или названием уже есть.'); throw error; });
    await audit(client, user, `${entity}.create`, entity, row.id, auditSafe(data));
    return row;
  }
  if (!keys.length) return one(`SELECT * FROM ${table} WHERE id = $1`, [id], client);
  const row = await one(`UPDATE ${table} SET ${keys.map((key, i) => `${key} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [id, ...Object.values(data)], client)
    .catch(error => { if (error.code === '23514') fail(400, 'INVALID', 'Проверьте значения полей.'); throw error; });
  if (!row) fail(404, 'NOT_FOUND', 'Запись не найдена.');
  await audit(client, user, `${entity}.update`, entity, id, auditSafe(data));
  return row;
}

/* ---------- Тренеры и пользователи ---------- */

async function coachInput(body, { partial = false } = {}) {
  const out = {};
  const has = key => !partial || Object.hasOwn(body, key);
  if (!partial) out.id = v.slug(body.id, 'ID тренера');
  if (has('name')) out.name = v.text(body.name, 150, { field: 'ФИО тренера', min: 2 });
  if (has('role')) out.role = v.text(body.role ?? 'Тренер по плаванию', 150, { field: 'Должность', min: 2 });
  if (has('image')) out.image = v.coachImage(body.image ?? '');
  if (has('phone')) out.phone = v.phone(body.phone ?? '', { optional: true });
  if (has('senior')) out.senior = body.senior === true;
  if (has('active')) out.active = body.active !== false;
  if (has('show_on_site')) out.show_on_site = body.show_on_site !== false;
  if (has('sort')) out.sort = v.int(body.sort ?? 0, { min: -10000, max: 10000 });
  return out;
}

async function userInput(client, body, { partial = false } = {}) {
  const out = {};
  const has = key => !partial || Object.hasOwn(body, key);
  if (!partial) {
    out.login = v.text(body.login, 40, { field: 'Логин', min: 3 }).toLowerCase();
    if (!/^[a-z0-9_.-]{3,40}$/.test(out.login)) fail(400, 'INVALID_LOGIN', 'Логин: латиница, цифры, точка, «-» и «_».');
  }
  if (has('name')) out.name = v.text(body.name, 120, { field: 'Имя', min: 2 });
  if (has('role')) out.role = v.oneOf(body.role, ['owner', 'admin', 'coach'], 'Роль');
  if (has('coach_id')) {
    out.coach_id = body.coach_id || null;
    if (out.coach_id && !await one('SELECT 1 FROM coaches WHERE id = $1', [out.coach_id], client)) fail(400, 'INVALID_COACH', 'Выберите тренера из списка.');
  }
  if (has('can_view_finance')) out.can_view_finance = body.can_view_finance === true;
  if (has('active')) out.active = body.active !== false;
  if (body.password !== undefined && body.password !== '') {
    if (!validPassword(body.password)) fail(400, 'WEAK_PASSWORD', 'Пароль: минимум 8 символов.');
    out.password_hash = await hashPassword(body.password);
  } else if (!partial) fail(400, 'WEAK_PASSWORD', 'Задайте пароль: минимум 8 символов.');
  if ((out.role ?? body.role) === 'coach' && !partial && !out.coach_id) fail(400, 'COACH_REQUIRED', 'Для роли «Тренер» выберите карточку тренера.');
  return out;
}

const userPublic = ({ password_hash, ...user }) => user;

/* ---------- Дашборд и отчёты ---------- */

async function dashboard(user) {
  const params = [];
  const scope = participantScope(user, params);
  const stats = await one(`SELECT
      count(*) FILTER (WHERE p.status = 'active')::int AS active,
      count(*) FILTER (WHERE p.status = 'paused')::int AS paused,
      count(*) FILTER (WHERE p.status <> 'left' AND p.payment_status IN ('pending', 'debt'))::int AS awaiting_payment,
      count(*) FILTER (WHERE p.status <> 'left' AND p.payment_status = 'debt')::int AS debt,
      count(*) FILTER (WHERE p.status = 'active' AND b.subscription_id IS NOT NULL AND b.lessons_left <= 0)::int AS zero_left,
      count(*) FILTER (WHERE p.status = 'active' AND b.lessons_left BETWEEN 1 AND 2)::int AS low_left,
      count(*) FILTER (WHERE p.status = 'active' AND b.ends_on IS NOT NULL AND b.ends_on <= current_date + 7)::int AS expiring
    FROM participants p LEFT JOIN participant_balance b ON b.participant_id = p.id LEFT JOIN groups g ON g.id = p.group_id WHERE ${scope}`, params);
  const groupParams = [];
  stats.groups = (await one(`SELECT count(*)::int AS n FROM groups g WHERE g.active AND ${groupScope(user, groupParams)}`, groupParams)).n;
  const todayParams = [v.today()];
  stats.visits_today = (await one(`SELECT count(*)::int AS n FROM attendance a JOIN participants p ON p.id = a.participant_id
    WHERE a.session_date = $1 AND a.cancelled_at IS NULL AND ${participantScope(user, todayParams)}`, todayParams)).n;
  if (can.manageParticipants(user)) {
    stats.new_leads = (await one("SELECT count(*)::int AS n FROM leads WHERE status = 'new'")).n;
    stats.new_event_registrations = (await one("SELECT count(*)::int AS n FROM event_registrations WHERE status = 'new'")).n;
  }
  if (can.finance(user)) {
    stats.month_payments = (await one("SELECT coalesce(sum(amount), 0) AS s FROM payments WHERE paid_on >= date_trunc('month', current_date)")).s;
  }
  const recentParams = [];
  const recent = await query(`SELECT l.id, l.action, l.details, l.created_at, u.name AS user_name, p.id AS participant_id, p.full_name
    FROM audit_log l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN participants p ON p.id = l.participant_id
    WHERE l.action <> 'user.login' AND ${can.seeAll(user) ? 'true' : `l.participant_id IS NOT NULL AND ${participantScope(user, recentParams)}`}
    ORDER BY l.created_at DESC, l.id DESC LIMIT 15`, recentParams);
  const todayGroups = await listGroups(user).then(groups => groups.filter(group => group.active && group.days.includes(weekday())));
  return { stats, recent: can.finance(user) ? recent : recent.filter(row => !row.action.startsWith('payment')), todayGroups };
}

function weekday() {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Almaty', weekday: 'short' }).format(new Date()).toLowerCase();
  return day.slice(0, 3);
}

function period(filters) {
  const from = v.date(filters.from || shiftDate(v.today(), -30), { field: 'Период с' });
  const to = v.date(filters.to || v.today(), { field: 'Период по' });
  if (to < from) fail(400, 'INVALID_PERIOD', 'Конец периода раньше начала.');
  return { from, to };
}

const fmtDate = value => value ? value.split('-').reverse().join('.') : '';
const DAY_SHORT = { mon: 'Пн', tue: 'Вт', wed: 'Ср', thu: 'Чт', fri: 'Пт', sat: 'Сб', sun: 'Вс' };
const groupTitle = row => row.group_id ? [row.group_name || row.group_id, row.days?.length ? row.days.map(day => DAY_SHORT[day]).join('/') : ''].filter(Boolean).join(' · ') : '';

async function report(user, kind, filters) {
  const finance = can.finance(user);
  if (kind === 'participants') {
    const rows = await listParticipants(user, { ...filters, status: filters.status || 'all' });
    return { title: 'Список участников', columns: ['ФИО', 'Телефон', 'Дата рождения', 'Тренер', 'Группа', 'Статус участника', 'Статус оплаты'],
      rows: rows.map(r => [r.full_name, r.phone, fmtDate(r.birth_date), r.coach_name || '', groupTitle(r), LABELS.status[r.status], LABELS.payment[r.payment_status]]) };
  }
  if (kind === 'balances') {
    const rows = await listParticipants(user, filters);
    return { title: 'Остатки занятий', columns: ['ФИО', 'Группа', 'Всего', 'Пройдено', 'Осталось', 'Действует до'],
      rows: rows.filter(r => r.has_subscription).map(r => [r.full_name, groupTitle(r), r.lessons_total, r.lessons_used, r.lessons_left, fmtDate(r.ends_on)]) };
  }
  if (kind === 'attendance') {
    const { from, to } = period(filters);
    const params = [from, to];
    const where = [participantScope(user, params)];
    if (filters.group) { params.push(filters.group); where.push(`a.group_id = $${params.length}`); }
    if (filters.coach) { params.push(filters.coach); where.push(`g.coach_id = $${params.length}`); }
    const rows = await query(`SELECT g.id AS group_id, g.name AS group_name, g.days, g.start_time, c.name AS coach_name,
        count(*) FILTER (WHERE a.cancelled_at IS NULL)::int AS visits,
        count(DISTINCT a.participant_id) FILTER (WHERE a.cancelled_at IS NULL)::int AS people,
        count(DISTINCT a.session_date) FILTER (WHERE a.cancelled_at IS NULL)::int AS sessions,
        count(*) FILTER (WHERE a.cancelled_at IS NOT NULL)::int AS cancelled
      FROM attendance a JOIN participants p ON p.id = a.participant_id
      LEFT JOIN groups g ON g.id = a.group_id LEFT JOIN coaches c ON c.id = g.coach_id
      WHERE a.session_date BETWEEN $1 AND $2 AND ${where.join(' AND ')}
      GROUP BY g.id, g.name, g.days, g.start_time, c.name ORDER BY visits DESC`, params);
    // Пропуски: участник активен в группе, а отметки за проведённую тренировку нет.
    const missedParams = [from, to];
    const missedRows = await query(`SELECT p.group_id, count(*)::int AS missed FROM participants p
      JOIN (SELECT DISTINCT group_id, session_date FROM attendance WHERE session_date BETWEEN $1 AND $2 AND cancelled_at IS NULL) s ON s.group_id = p.group_id
      WHERE p.status = 'active' AND ${participantScope(user, missedParams)} AND NOT EXISTS (
        SELECT 1 FROM attendance a WHERE a.participant_id = p.id AND a.group_id = s.group_id AND a.session_date = s.session_date AND a.cancelled_at IS NULL)
      GROUP BY p.group_id`, missedParams);
    const missed = Object.fromEntries(missedRows.map(r => [r.group_id, r.missed]));
    return { title: `Посещаемость ${fmtDate(from)} — ${fmtDate(to)}`, columns: ['Группа', 'Тренер', 'Тренировок', 'Посещений', 'Участников', 'Пропусков', 'Отменено отметок'],
      rows: rows.map(r => [groupTitle(r) || 'Без группы', r.coach_name || '', r.sessions, r.visits, r.people, missed[r.group_id] ?? 0, r.cancelled]) };
  }
  if (kind === 'payments') {
    if (!finance) fail(403, 'FORBIDDEN', 'Финансовые отчёты недоступны.');
    const rows = await listPayments(user, filters);
    const total = rows.reduce((sum, r) => sum + Number(r.amount), 0);
    return { title: `Оплаты ${fmtDate(period(filters).from)} — ${fmtDate(period(filters).to)} · итого ${total.toLocaleString('ru-RU')} ₸`,
      columns: ['Дата', 'Участник', 'Сумма, ₸', 'Способ', 'Тренер', 'Группа', 'Статус оплаты', 'Комментарий'],
      rows: rows.map(r => [fmtDate(r.paid_on), r.full_name, r.amount, LABELS.method[r.method], r.coach_name || '', groupTitle(r), LABELS.payment[r.payment_status], r.comment]) };
  }
  if (kind === 'load') {
    const rows = await listGroups(user);
    return { title: 'Загрузка групп', columns: ['Группа', 'Тренер', 'Активных', 'На паузе', 'Лимит', 'Свободно'],
      rows: rows.map(r => [groupTitle(r), r.coach_name || '', r.members, r.paused, r.capacity ?? '—', r.capacity ? Math.max(r.capacity - r.members, 0) : '—']) };
  }
  if (kind === 'visits') {
    const { from, to } = period(filters);
    const params = [from, to];
    const rows = await query(`SELECT a.session_date, p.full_name, g.id AS group_id, g.name AS group_name, g.days, g.start_time, u.name AS created_by_name, a.created_at, a.cancelled_at, a.cancel_reason
      FROM attendance a JOIN participants p ON p.id = a.participant_id LEFT JOIN groups g ON g.id = a.group_id LEFT JOIN users u ON u.id = a.created_by
      WHERE a.session_date BETWEEN $1 AND $2 AND ${participantScope(user, params)} ORDER BY a.session_date DESC, p.full_name`, params);
    return { title: `Журнал посещений ${fmtDate(from)} — ${fmtDate(to)}`, columns: ['Дата', 'Участник', 'Группа', 'Отметил', 'Время отметки', 'Отменено', 'Причина отмены'],
      rows: rows.map(r => [fmtDate(r.session_date), r.full_name, groupTitle(r), r.created_by_name || '', new Date(r.created_at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' }), r.cancelled_at ? 'да' : '', r.cancel_reason || '']) };
  }
  fail(404, 'NOT_FOUND', 'Неизвестный отчёт.');
}

async function listPayments(user, filters) {
  if (!can.finance(user)) fail(403, 'FORBIDDEN', 'Раздел оплат недоступен.');
  const { from, to } = period(filters);
  const params = [from, to];
  const where = [participantScope(user, params)];
  if (filters.method && PAYMENT_METHODS.includes(filters.method)) { params.push(filters.method); where.push(`pay.method = $${params.length}`); }
  if (filters.participant) { params.push(Number(filters.participant) || 0); where.push(`pay.participant_id = $${params.length}`); }
  if (filters.payment && PAYMENT_STATUSES.includes(filters.payment)) { params.push(filters.payment); where.push(`p.payment_status = $${params.length}`); }
  return query(`SELECT pay.*, p.full_name, p.payment_status, p.group_id, g.name AS group_name, g.days, g.start_time, c.name AS coach_name, u.name AS created_by_name,
      s.lessons_total AS subscription_lessons, s.starts_on AS subscription_starts_on
    FROM payments pay JOIN participants p ON p.id = pay.participant_id
    LEFT JOIN groups g ON g.id = p.group_id LEFT JOIN coaches c ON c.id = coalesce(p.coach_id, g.coach_id)
    LEFT JOIN users u ON u.id = pay.created_by LEFT JOIN subscriptions s ON s.id = pay.subscription_id
    WHERE pay.paid_on BETWEEN $1 AND $2 AND ${where.join(' AND ')} ORDER BY pay.paid_on DESC, pay.id DESC LIMIT 5000`, params);
}

/* ---------- Импорт участников из CSV/Excel ---------- */

async function importParticipants(user, body) {
  // Переводы строк здесь нужны, поэтому без v.text (он заменяет управляющие символы пробелами).
  if (typeof body.csv !== 'string' || !body.csv.trim() || body.csv.length > 2_000_000) fail(400, 'INVALID_FILE', 'Выберите CSV-файл до 2 МБ.');
  const rows = parseCsv(body.csv.replace(/^﻿/, ''));
  if (rows.length < 2) fail(400, 'EMPTY', 'В файле нет строк с участниками.');
  const header = rows[0].map(cell => cell.trim().toLowerCase());
  const col = names => header.findIndex(cell => names.some(name => cell.includes(name)));
  const idx = { name: col(['фио', 'имя', 'name']), birth: col(['рожд', 'birth']), phone: col(['телефон', 'phone']), group: col(['группа', 'group']), lessons: col(['всего', 'абонемент', 'lessons']), used: col(['пройдено', 'used']), comment: col(['коммент', 'comment']), coach: col(['тренер', 'coach']) };
  if (idx.name < 0) fail(400, 'NO_NAME_COLUMN', 'Нужен столбец «ФИО».');
  const groups = await query('SELECT id, name FROM groups');
  const coaches = await query('SELECT id, name FROM coaches');
  const findCoach = value => { const q = value.trim().toLowerCase(); return q ? coaches.find(c => c.id === q || c.name.toLowerCase() === q || c.name.toLowerCase().split(/\s+/).some(part => part === q))?.id ?? null : null; };
  const findGroup = value => groups.find(g => g.id === value.trim() || (g.name && g.name.toLowerCase() === value.trim().toLowerCase()))?.id ?? null;
  const parseDate = value => {
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value.trim()) || null;
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : null;
  };
  let created = 0;
  const errors = [];
  for (const [index, row] of rows.slice(1).entries()) {
    const get = key => (idx[key] >= 0 ? row[idx[key]] ?? '' : '').trim();
    if (!get('name')) continue;
    try {
      const lessons = Number(get('lessons')) || 0;
      const participant = await createParticipant(user, {
        full_name: get('name'), birth_date: parseDate(get('birth')), phone: get('phone'), group_id: findGroup(get('group')), coach_id: findCoach(get('coach')),
        comment: get('comment'), payment_status: 'pending', status: 'active',
        subscription: lessons > 0 ? { lessons_total: lessons } : undefined,
      });
      const used = Number(get('used')) || 0;
      if (lessons > 0 && used > 0) await adjust(user, participant.id, { kind: 'used', delta: Math.min(used, 500), reason: 'Импорт: пройдено до переноса в систему' });
      created++;
    } catch (error) {
      errors.push(`Строка ${index + 2}: ${error.message}`);
    }
  }
  return { created, errors: errors.slice(0, 50) };
}

/* ---------- Маршруты ---------- */

export function mountCrm(router) {
  const owner = requireRole(can.manageSystem);
  const manager = requireRole(can.manageParticipants);
  const finance = requireRole(can.finance);

  router.post('/api/crm/login', async (req, res) => {
    const login = v.text(req.body.login ?? '', 40, { field: 'Логин' }).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
    // Подбор пароля: 10 ошибок на логин или 30 с одного IP за 15 минут — пауза.
    const ip = clientIp(req);
    if (await current('login-fail', login) >= 10 || await current('login-fail-ip', ip) >= 30) {
      fail(429, 'TOO_MANY_ATTEMPTS', 'Слишком много неудачных попыток входа. Подождите 15 минут.');
    }
    const user = await one('SELECT * FROM users WHERE login = $1 AND active', [login]);
    // Одинаковый ответ для неизвестного логина и неверного пароля.
    if (!user || !await verifyPassword(password, user.password_hash)) {
      const byLogin = await hit('login-fail', login, 15);
      const byIp = await hit('login-fail-ip', ip, 15);
      // В журнал (и Telegram) — один раз, в момент блокировки.
      if (byLogin === 10 || byIp === 30) await audit(pool, null, 'user.login_blocked', 'user', null, { login, ip, reason: byLogin === 10 ? 'login' : 'ip' });
      await new Promise(resolve => setTimeout(resolve, 400));
      fail(401, 'BAD_LOGIN', 'Неверный логин или пароль.');
    }
    await reset('login-fail', login);
    await audit(pool, user, 'user.login', 'user', user.id, { login: user.login, ip });
    res.setHeader('Set-Cookie', await createSession(user.id));
    return { ok: true, user: userPublic(user) };
  });
  router.post('/api/crm/logout', async (req, res) => {
    res.setHeader('Set-Cookie', await destroySession(req));
    return { ok: true };
  });
  router.get('/api/crm/me', requireAuth, async req => {
    const params = [];
    return {
      user: req.user,
      permissions: { manageSystem: can.manageSystem(req.user), manageParticipants: can.manageParticipants(req.user), finance: can.finance(req.user), seeAll: can.seeAll(req.user), overrideLimits: can.overrideLimits(req.user) },
      coaches: await query('SELECT id, name, role, image, phone, senior, active, show_on_site, sort FROM coaches ORDER BY senior DESC, sort, name'),
      groups: await query(`SELECT g.*, c.name AS coach_name FROM groups g LEFT JOIN coaches c ON c.id = g.coach_id WHERE ${groupScope(req.user, params)} ORDER BY g.audience, g.days[1], g.start_time`, params),
      directions: await query('SELECT * FROM directions ORDER BY name'),
      today: v.today(),
    };
  });
  router.post('/api/crm/me/password', requireAuth, async req => {
    const user = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!await verifyPassword(String(req.body.current ?? ''), user.password_hash)) fail(400, 'BAD_PASSWORD', 'Текущий пароль указан неверно.');
    if (!validPassword(req.body.next)) fail(400, 'WEAK_PASSWORD', 'Новый пароль: минимум 8 символов.');
    await query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, await hashPassword(req.body.next)]);
    return { ok: true };
  });

  router.get('/api/crm/dashboard', requireAuth, async req => dashboard(req.user));

  router.get('/api/crm/participants', requireAuth, async req => ({ participants: await listParticipants(req.user, req.query) }));
  router.post('/api/crm/participants', manager, async req => ({ participant: await createParticipant(req.user, req.body) }));
  router.get('/api/crm/participants/:id', requireAuth, async req => participantCard(req.user, req.params.id));
  router.patch('/api/crm/participants/:id', requireAuth, async req => ({ participant: await updateParticipant(req.user, req.params.id, req.body) }));
  router.delete('/api/crm/participants/:id', owner, async req => {
    // Полное удаление — только по запросу о персональных данных. Обычный уход — статус «Ушёл».
    if (req.body.confirm !== 'УДАЛИТЬ') fail(400, 'CONFIRM_REQUIRED', 'Для удаления введите слово УДАЛИТЬ.');
    return tx(async client => {
      const p = await accessibleParticipant(client, req.user, req.params.id, { lock: true });
      await client.query('DELETE FROM participants WHERE id = $1', [p.id]);
      await audit(client, req.user, 'participant.delete', 'participant', p.id, { full_name: p.full_name });
      return { ok: true };
    });
  });
  router.post('/api/crm/participants/:id/attend', requireAuth, async req => markAttendance(req.user, req.params.id, req.body));
  router.post('/api/crm/participants/:id/unattend', requireAuth, async req => unmarkAttendance(req.user, req.params.id, req.body));
  router.post('/api/crm/participants/:id/adjust', owner, async req => ({ participant: await adjust(req.user, req.params.id, req.body) }));
  router.post('/api/crm/participants/:id/subscriptions', manager, async req => tx(async client => {
    const p = await accessibleParticipant(client, req.user, req.params.id, { lock: true });
    const sub = await subscriptionInput(req.body);
    const payment = req.body.paid && sub.price > 0 && can.finance(req.user) ? { amount: sub.price, paid_on: v.date(req.body.paid_on || v.today()), method: v.oneOf(req.body.method || 'cash', PAYMENT_METHODS, 'Способ оплаты') } : null;
    await insertSubscription(client, req.user, p.id, sub, { payment });
    if (p.status === 'paused' && req.body.activate !== false) await client.query("UPDATE participants SET status = 'active' WHERE id = $1", [p.id]);
    return { participant: await getParticipantRow(client, req.user, p.id) };
  }));
  router.post('/api/crm/subscriptions/:id/freeze', manager, async req => tx(async client => {
    const sub = await one('SELECT * FROM subscriptions WHERE id = $1', [v.int(req.params.id, { min: 1 })], client);
    if (!sub) fail(404, 'NOT_FOUND', 'Абонемент не найден.');
    await accessibleParticipant(client, req.user, sub.participant_id, { lock: true });
    const startsOn = v.date(req.body.starts_on, { field: 'Начало заморозки' });
    const endsOn = v.date(req.body.ends_on, { field: 'Конец заморозки' });
    if (endsOn < startsOn) fail(400, 'INVALID_DATE', 'Конец заморозки раньше начала.');
    const reason = v.text(req.body.reason ?? '', 300, { field: 'Причина', min: 2 });
    const overlap = await one('SELECT 1 FROM attendance WHERE subscription_id = $1 AND session_date BETWEEN $2 AND $3 AND cancelled_at IS NULL', [sub.id, startsOn, endsOn], client);
    if (overlap) fail(409, 'HAS_VISITS', 'В этом периоде уже есть посещения. Отмените их или выберите другие даты.');
    const row = await one('INSERT INTO freezes(subscription_id, starts_on, ends_on, reason, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [sub.id, startsOn, endsOn, reason, req.user.id], client);
    // Срок действия абонемента продлевается на длительность заморозки.
    const days = Math.round((Date.parse(endsOn) - Date.parse(startsOn)) / 86400000) + 1;
    if (sub.ends_on) await client.query('UPDATE subscriptions SET ends_on = ends_on + $2::int WHERE id = $1', [sub.id, days]);
    if (startsOn <= v.today() && endsOn >= v.today()) await client.query("UPDATE participants SET status = 'paused', updated_at = now() WHERE id = $1", [sub.participant_id]);
    await audit(client, req.user, 'subscription.freeze', 'freeze', row.id, { starts_on: startsOn, ends_on: endsOn, reason, extended_days: sub.ends_on ? days : 0 }, sub.participant_id);
    return { participant: await getParticipantRow(client, req.user, sub.participant_id) };
  }));
  router.post('/api/crm/attendance/:id/cancel', requireAuth, async req => tx(async client => {
    const row = await one('SELECT * FROM attendance WHERE id = $1 FOR UPDATE', [v.int(req.params.id, { min: 1 })], client);
    if (!row) fail(404, 'NOT_FOUND', 'Отметка не найдена.');
    await accessibleParticipant(client, req.user, row.participant_id);
    if (!can.manageParticipants(req.user) && (row.created_by !== req.user.id || row.session_date < shiftDate(v.today(), -7))) fail(403, 'FORBIDDEN', 'Эту отметку может отменить только владелец или администратор.');
    await cancelAttendanceRow(client, req.user, row, v.text(req.body.reason ?? '', 300, { field: 'Причина' }));
    return { participant: await getParticipantRow(client, req.user, row.participant_id) };
  }));

  router.get('/api/crm/groups', requireAuth, async req => ({ groups: await listGroups(req.user) }));
  router.get('/api/crm/groups/:id/roster', requireAuth, async req => roster(req.user, req.params.id, req.query.date));
  router.post('/api/crm/groups', owner, async req => tx(async client => ({ group: await upsert(client, req.user, 'groups', undefined, await groupInput(client, req.body), 'group') })));
  router.patch('/api/crm/groups/:id', owner, async req => tx(async client => ({ group: await upsert(client, req.user, 'groups', req.params.id, await groupInput(client, req.body, { partial: true }), 'group') })));

  router.get('/api/crm/coaches', requireAuth, async () => ({ coaches: await query(`SELECT c.*, (SELECT count(*)::int FROM groups g WHERE g.coach_id = c.id AND g.active) AS groups_count,
      (SELECT json_agg(json_build_object('id', u.id, 'login', u.login)) FROM users u WHERE u.coach_id = c.id) AS accounts FROM coaches c ORDER BY c.senior DESC, c.sort, c.name`) }));
  router.post('/api/crm/coaches', owner, async req => tx(async client => ({ coach: await upsert(client, req.user, 'coaches', undefined, await coachInput(req.body), 'coach') })));
  router.patch('/api/crm/coaches/:id', owner, async req => tx(async client => ({ coach: await upsert(client, req.user, 'coaches', req.params.id, await coachInput(req.body, { partial: true }), 'coach') })));

  router.get('/api/crm/users', owner, async () => ({ users: await query('SELECT u.id, u.login, u.name, u.role, u.coach_id, u.can_view_finance, u.active, u.created_at, c.name AS coach_name FROM users u LEFT JOIN coaches c ON c.id = u.coach_id ORDER BY u.role, u.name') }));
  router.post('/api/crm/users', owner, async req => tx(async client => ({ user: userPublic(await upsert(client, req.user, 'users', undefined, await userInput(client, req.body), 'user')) })));
  router.patch('/api/crm/users/:id', owner, async req => tx(async client => {
    const id = v.int(req.params.id, { min: 1 });
    const data = await userInput(client, req.body, { partial: true });
    if (id === req.user.id && (data.role && data.role !== 'owner' || data.active === false)) fail(400, 'SELF_LOCKOUT', 'Нельзя снять права владельца с самого себя.');
    const user = await upsert(client, req.user, 'users', id, data, 'user');
    if (data.password_hash || data.active === false) await client.query('DELETE FROM sessions WHERE user_id = $1 AND $2', [id, id !== req.user.id]);
    return { user: userPublic(user) };
  }));

  router.post('/api/crm/directions', owner, async req => tx(async client => ({ direction: await upsert(client, req.user, 'directions', undefined, { name: v.text(req.body.name, 80, { field: 'Направление', min: 2 }), active: true }, 'direction') })));
  router.patch('/api/crm/directions/:id', owner, async req => tx(async client => ({ direction: await upsert(client, req.user, 'directions', v.int(req.params.id, { min: 1 }), {
    ...(req.body.name !== undefined ? { name: v.text(req.body.name, 80, { field: 'Направление', min: 2 }) } : {}),
    ...(req.body.active !== undefined ? { active: req.body.active !== false } : {}),
  }, 'direction') })));

  router.get('/api/crm/payments', finance, async req => ({ payments: await listPayments(req.user, req.query) }));
  router.post('/api/crm/payments', requireRole(user => can.manageParticipants(user) && can.finance(user)), async req => tx(async client => {
    const p = await accessibleParticipant(client, req.user, req.body.participant_id, { lock: true });
    const data = paymentInput(req.body);
    let subscriptionId = req.body.subscription_id ? v.int(req.body.subscription_id, { min: 1 }) : null;
    if (subscriptionId && !await one('SELECT 1 FROM subscriptions WHERE id = $1 AND participant_id = $2', [subscriptionId, p.id], client)) fail(400, 'INVALID_SUBSCRIPTION', 'Абонемент не принадлежит участнику.');
    await insertPayment(client, req.user, { participant_id: p.id, subscription_id: subscriptionId, ...data });
    return { participant: await getParticipantRow(client, req.user, p.id) };
  }));

  router.get('/api/crm/leads', manager, async req => ({ leads: await query(`SELECT l.*, c.name AS coach_name, g.audience FROM leads l
      LEFT JOIN coaches c ON c.id = l.coach_id LEFT JOIN groups g ON g.id = l.group_id
      WHERE ($1 = 'all' OR l.status = $1) ORDER BY l.created_at DESC LIMIT 500`, [['new', 'contacted', 'converted', 'rejected'].includes(req.query.status) ? req.query.status : 'all']) }));
  router.patch('/api/crm/leads/:id', manager, async req => tx(async client => {
    const status = v.oneOf(req.body.status, ['new', 'contacted', 'rejected'], 'Статус заявки');
    const row = await one("UPDATE leads SET status = $2, note = $3 WHERE id = $1 AND status <> 'converted' RETURNING *", [req.params.id, status, v.text(req.body.note ?? '', 1000, { field: 'Заметка' })], client);
    if (!row) fail(409, 'LEAD_LOCKED', 'Заявка не найдена или уже оформлена.');
    await audit(client, req.user, 'lead.update', 'lead', row.id, { status });
    return { lead: row };
  }));
  router.post('/api/crm/leads/:id/convert', manager, async req => {
    const lead = /^[0-9a-f-]{36}$/.test(req.params.id) ? await one('SELECT status FROM leads WHERE id = $1', [req.params.id]) : null;
    if (!lead) fail(404, 'NOT_FOUND', 'Заявка не найдена.');
    if (lead.status === 'converted') fail(409, 'LEAD_CONVERTED', 'Эта заявка уже оформлена.');
    return { participant: await createParticipant(req.user, req.body, { leadId: req.params.id }) };
  });
  router.get('/api/crm/event-registrations', manager, async () => ({ registrations: await query('SELECT * FROM event_registrations ORDER BY created_at DESC LIMIT 1000') }));
  router.patch('/api/crm/event-registrations/:id', manager, async req => tx(async client => {
    const status = v.oneOf(req.body.status, ['new', 'confirmed', 'rejected'], 'Статус');
    const row = await one('UPDATE event_registrations SET status = $2 WHERE id = $1 RETURNING *', [req.params.id, status], client);
    if (!row) fail(404, 'NOT_FOUND', 'Регистрация не найдена.');
    await audit(client, req.user, 'event_registration.update', 'event_registration', row.id, { status });
    return { registration: row };
  }));

  router.get('/api/crm/settings', owner, async () => ({ keys: PUBLIC_SETTING_KEYS, settings: Object.fromEntries((await query('SELECT key, value FROM settings')).map(r => [r.key, r.value])) }));
  router.put('/api/crm/settings', owner, async req => tx(async client => {
    const changed = {};
    for (const key of PUBLIC_SETTING_KEYS) {
      if (typeof req.body[key] !== 'string') continue;
      const value = v.text(req.body[key], 2000, { field: key });
      await client.query('INSERT INTO settings(key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
      changed[key] = value;
    }
    await audit(client, req.user, 'settings.update', 'settings', null, { keys: Object.keys(changed) });
    return { ok: true };
  }));

  router.get('/api/crm/audit', owner, async req => ({ entries: await query(`SELECT l.*, u.name AS user_name, p.full_name FROM audit_log l
      LEFT JOIN users u ON u.id = l.user_id LEFT JOIN participants p ON p.id = l.participant_id ORDER BY l.created_at DESC, l.id DESC LIMIT $1`, [Math.min(Number(req.query.limit) || 200, 1000)]) }));

  router.get('/api/crm/reports/:kind', requireAuth, async req => report(req.user, req.params.kind, req.query));
  router.get('/api/crm/export/:kind', requireAuth, async (req, res) => {
    const data = await report(req.user, req.params.kind.replace(/\.csv$/, ''), req.query);
    return { $file: { name: `spartan-${req.params.kind.replace(/\.csv$/, '')}-${v.today()}.csv`, type: 'text/csv; charset=utf-8', body: toCsv([data.columns, ...data.rows]) } };
  });
  router.post('/api/crm/import/participants', owner, async req => importParticipants(req.user, req.body));

  return { currentUser };
}

export { LABELS };
