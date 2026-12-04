/**
 * Интеграционные тесты сервера CRM на отдельной базе spartan_test (Docker: npm run db:up).
 * Без доступной базы тесты пропускаются.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL || 'postgres://spartan:spartan_local@127.0.0.1:5433/spartan';
const TEST_URL = ADMIN_URL.replace(/\/[^/]+$/, '/spartan_test');

let available = true;
try {
  const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS spartan_test WITH (FORCE)');
  await admin.query('CREATE DATABASE spartan_test');
  await admin.end();
} catch {
  available = false;
}

const skip = available ? false : 'Postgres недоступен — запустите npm run db:up';
let base, server, pool, seed;

if (available) {
  process.env.DATABASE_URL = TEST_URL;
  process.env.OWNER_LOGIN = 'owner';
  process.env.OWNER_PASSWORD = 'owner-test-pass';
  process.env.TELEGRAM_BOT_TOKEN = '';
  process.env.TELEGRAM_CHAT_ID = '';
  ({ pool } = await import('../server/db.mjs'));
  ({ seed } = await import('../server/seed.mjs'));
  const { createApp } = await import('../server/app.mjs');
  await seed();
  server = createApp();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
}

test.after(async () => {
  if (!available) return;
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

async function session(login, password) {
  const response = await fetch(`${base}/api/crm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login, password }) });
  assert.equal(response.status, 200, `login ${login}`);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  return async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}/api/crm${path}`, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  };
}

const publicPost = (path, body) => fetch(`${base}/api/public/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, data: await r.json() }));
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());
const shift = days => { const d = new Date(`${today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

test('site bootstrap is served from Postgres in the site format: 17 coach groups, 4 coaches, texts', { skip }, async () => {
  const data = await fetch(`${base}/api/public/bootstrap`).then(r => r.json());
  assert.equal(data.ok, true);
  assert.equal(data.schedule.length, 17);
  assert.deepEqual(Object.keys(data.schedule[0]).sort(), ['active', 'audience', 'coachId', 'days', 'end', 'id', 'level', 'start']);
  assert.equal(data.coaches.length, 4);
  assert.equal(data.settings.brandName, 'SPARTAN SWIM');
  const config = await fetch(`${base}/site-config.json`).then(r => r.json());
  assert.equal(config.apiUrl, '/api/public');
});

test('site booking becomes a CRM lead bound to the group coach; master and forged data are rejected', { skip }, async () => {
  const booking = { action: 'register', groupId: 'konstantin-children-tts-1100', coachId: 'erik', name: 'Анна', phone: '87071112233', participantName: 'Тимур', age: 8, experience: 'beginner', consent: true, requestId: 'req-lead-00001' };
  const first = await publicPost('register', booking);
  assert.equal(first.status, 200);
  const again = await publicPost('register', booking);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.registrationId, first.data.registrationId);
  await pool.query("INSERT INTO groups(id, name, audience, coach_id, days, start_time, end_time, level) VALUES ('erik-master-test', 'Мастер', 'adults', 'erik', '{mon}', '07:00', '08:00', 'master')");
  assert.equal((await publicPost('register', { ...booking, groupId: 'erik-master-test', requestId: 'req-master-01' })).data.error.code, 'MASTER_CLOSED');
  assert.equal((await publicPost('register', { ...booking, groupId: 'children-mwf-0800', requestId: 'req-oldgrp-01' })).data.error.code, 'GROUP_UNAVAILABLE', 'старые группы без тренера закрыты');
  assert.equal((await publicPost('register', { ...booking, consent: false, requestId: 'req-consent-1' })).data.error.code, 'CONSENT_REQUIRED');
  assert.equal((await publicPost('register', { ...booking, age: 30, requestId: 'req-age-0001' })).data.error.code, 'INVALID_AGE');

  const owner = await session('owner', 'owner-test-pass');
  const { data } = await owner('/leads?status=new');
  assert.equal(data.leads.length, 1);
  assert.equal(data.leads[0].phone, '+7 707 111 22 33');
  assert.equal(data.leads[0].coach_name, 'Романенко Константин Максимович', 'тренер берётся из группы, а не из запроса');
  const converted = await owner(`/leads/${data.leads[0].id}/convert`, { method: 'POST', body: { full_name: 'Тимур', phone: data.leads[0].phone, group_id: data.leads[0].group_id, payment_status: 'trial' } });
  assert.equal(converted.status, 200);
  assert.equal(converted.data.participant.coach_id, 'konstantin', 'тренер подставляется из группы');
  assert.equal((await owner(`/leads/${data.leads[0].id}/convert`, { method: 'POST', body: { full_name: 'Тимур' } })).data.error.code, 'LEAD_CONVERTED');
});

test('tournament registration is validated by age group and stored once', { skip }, async () => {
  const body = { action: 'event_register', eventId: 'leonidas-2027', name: 'Иванов Пётр', gender: 'male', birthDate: '1990-01-04', phone: '+7 707 000 11 22', distances: ['free50', 'relayIm'], consent: true, requestId: 'req-event-0001' };
  const saved = await publicPost('event-register', body);
  assert.equal(saved.status, 200);
  const row = (await pool.query('SELECT * FROM event_registrations WHERE request_id = $1', [body.requestId])).rows[0];
  assert.equal(row.age_on_event_day, 36);
  assert.equal(row.age_group, '30–39');
  assert.equal((await publicPost('event-register', { ...body, birthDate: '2010-01-01', requestId: 'req-event-0002' })).data.error.code, 'AGE_NOT_ALLOWED');
  assert.equal((await publicPost('event-register', { ...body, distances: ['im200'], requestId: 'req-event-0003' })).data.error.code, 'INVALID_DISTANCE');
});

test('«+» records one visit, blocks a second one for the same session, «−» never goes below zero', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  const { data } = await owner('/participants', { method: 'POST', body: { full_name: 'Иванов Иван', group_id: 'erik-children-tts-1600', payment_status: 'paid', subscription: { lessons_total: 2, price: 10000, paid: true } } });
  const id = data.participant.id;
  assert.deepEqual([data.participant.lessons_total, data.participant.lessons_used, data.participant.lessons_left], [2, 0, 2]);

  const plus = await owner(`/participants/${id}/attend`, { method: 'POST', body: { date: today() } });
  assert.equal(plus.data.participant.lessons_left, 1);
  const dup = await owner(`/participants/${id}/attend`, { method: 'POST', body: { date: today() } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error.code, 'DUPLICATE');

  await owner(`/participants/${id}/attend`, { method: 'POST', body: { date: shift(-2) } });
  const zero = await owner(`/participants/${id}/attend`, { method: 'POST', body: { date: shift(-4) } });
  assert.equal(zero.data.error.code, 'NO_LESSONS', 'остаток 0 — нужно подтверждение');
  const forced = await owner(`/participants/${id}/attend`, { method: 'POST', body: { date: shift(-4), confirm: true } });
  assert.equal(forced.data.participant.lessons_left, -1);
  assert.equal(forced.data.participant.payment_status, 'debt');

  for (let i = 0; i < 3; i++) assert.equal((await owner(`/participants/${id}/unattend`, { method: 'POST', body: { reason: 'тест' } })).status, 200);
  const below = await owner(`/participants/${id}/unattend`, { method: 'POST', body: {} });
  assert.equal(below.data.error.code, 'NOTHING_TO_CANCEL');

  const card = await owner(`/participants/${id}`);
  assert.equal(card.data.attendance.length, 3, 'отменённые отметки не удаляются');
  assert.ok(card.data.attendance.every(a => a.cancelled_at));
  assert.ok(card.data.history.some(h => h.action === 'attendance.cancel' && h.details.reason === 'тест'));
  assert.equal(card.data.participant.lessons_used, 0);
});

test('freeze blocks visits in its period and extends the subscription end date', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  const { data } = await owner('/participants', { method: 'POST', body: { full_name: 'Петрова Анна', group_id: 'erik-children-mwf-1900', subscription: { lessons_total: 8, ends_on: shift(20) } } });
  const card = await owner(`/participants/${data.participant.id}`);
  const frozen = await owner(`/subscriptions/${card.data.subscriptions[0].id}/freeze`, { method: 'POST', body: { starts_on: shift(-3), ends_on: shift(3), reason: 'Болезнь' } });
  assert.equal(frozen.data.participant.status, 'paused');
  assert.equal(frozen.data.participant.ends_on, shift(27));
  const blocked = await owner(`/participants/${data.participant.id}/attend`, { method: 'POST', body: { date: today() } });
  assert.equal(blocked.data.error.code, 'FROZEN');
});

test('coach sees only own groups, no finance, cannot delete or override the zero balance', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  assert.equal((await owner('/users', { method: 'POST', body: { login: 'erik', name: 'Эрик', role: 'coach', coach_id: 'erik', password: 'coach-pass-1' } })).status, 200);
  const coach = await session('erik', 'coach-pass-1');
  const groups = (await coach('/groups')).data.groups;
  assert.ok(groups.length > 0 && groups.every(g => g.coach_id === 'erik'));
  const { participants } = (await coach('/participants')).data;
  assert.ok(participants.every(p => p.price === undefined && p.last_paid_amount === undefined));
  assert.equal((await coach('/payments')).status, 403);
  assert.equal((await coach('/reports/payments')).status, 403);
  assert.equal((await coach('/leads')).status, 403);

  const foreign = (await owner('/participants', { method: 'POST', body: { full_name: 'Чужой Участник', group_id: 'konstantin-children-tts-1100' } })).data.participant;
  assert.equal(foreign.coach_id, 'konstantin');
  assert.equal((await coach(`/participants/${foreign.id}`)).status, 404);
  const own = (await owner('/participants', { method: 'POST', body: { full_name: 'Свой Участник', group_id: 'erik-children-mwf-1900', subscription: { lessons_total: 1 } } })).data.participant;
  assert.equal((await coach(`/participants/${own.id}`, { method: 'DELETE', body: { confirm: 'УДАЛИТЬ' } })).status, 403);
  const patched = await coach(`/participants/${own.id}`, { method: 'PATCH', body: { group_id: null, comment: 'Пропустит пятницу' } });
  assert.equal(patched.data.participant.group_id, 'erik-children-mwf-1900', 'тренер меняет только комментарий');
  assert.equal(patched.data.participant.comment, 'Пропустит пятницу');
  await coach(`/participants/${own.id}/attend`, { method: 'POST', body: { date: shift(-1) } });
  const limit = await coach(`/participants/${own.id}/attend`, { method: 'POST', body: { date: today(), confirm: true } });
  assert.equal(limit.data.error.code, 'NO_LESSONS');
  assert.equal(limit.data.error.needsOwner, true);
});

test('CRM rejects anonymous access and cross-site writes; exports CSV for Excel', { skip }, async () => {
  assert.equal((await fetch(`${base}/api/crm/participants`)).status, 401);
  const response = await fetch(`${base}/api/crm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'owner', password: 'wrong-password' }) });
  assert.equal(response.status, 401);
  const owner = await session('owner', 'owner-test-pass');
  const cookie = (await fetch(`${base}/api/crm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'owner', password: 'owner-test-pass' }) })).headers.get('set-cookie').split(';')[0];
  const csrf = await fetch(`${base}/api/crm/participants`, { method: 'POST', headers: { cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{"full_name":"X Y"}' });
  assert.equal(csrf.status, 403);
  const csv = await owner('/export/participants');
  assert.ok(csv.data.replace(/^﻿/, '').startsWith('ФИО;Телефон;'));
  const audit = await owner('/audit');
  assert.ok(!JSON.stringify(audit.data).includes('scrypt$'), 'хэши паролей не попадают в журнал');
});

test('a client is always bound to a coach: no group and no coach is rejected, group change moves the coach', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  assert.equal((await owner('/participants', { method: 'POST', body: { full_name: 'Без Тренера' } })).data.error.code, 'COACH_REQUIRED');
  const p = (await owner('/participants', { method: 'POST', body: { full_name: 'Клиент Эрика', group_id: 'erik-adults-mwf-0800' } })).data.participant;
  assert.equal(p.coach_id, 'erik');
  const moved = (await owner(`/participants/${p.id}`, { method: 'PATCH', body: { group_id: 'konstantin-adults-tt-2000' } })).data.participant;
  assert.equal(moved.coach_id, 'konstantin');
  assert.equal((await owner(`/participants/${p.id}`, { method: 'PATCH', body: { group_id: null, coach_id: null } })).data.error.code, 'COACH_REQUIRED');
  assert.equal((await owner('/groups', { method: 'POST', body: { id: 'no-coach', audience: 'adults', days: ['mon'], start_time: '07:00', end_time: '08:00', coach_id: '' } })).data.error.code, 'COACH_REQUIRED');
});

test('CSV import creates participants with lessons already used', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  const csv = 'ФИО;Дата рождения;Телефон;Группа;Всего занятий;Пройдено\nСидоров Олег;05.03.2014;87075556677;erik-children-mwf-1900;12;5\n;;;;;\n';
  const result = await owner('/import/participants', { method: 'POST', body: { csv } });
  assert.equal(result.data.created, 1, JSON.stringify(result.data));
  const { participants } = (await owner('/participants?q=Сидоров')).data;
  assert.deepEqual([participants[0].birth_date, participants[0].phone, participants[0].lessons_left], ['2014-03-05', '+7 707 555 66 77', 7]);
});

test('Google Sheets export moves texts, leads and tournament entries once, without new Telegram sends', { skip }, async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { importSheets } = await import('../server/import-sheets.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'sheets-'));
  writeFileSync(path.join(dir, 'settings.csv'), 'key,value\nchildrenPrice,"16 000 ₸ / 8 занятий"\nunknownKey,x\n');
  writeFileSync(path.join(dir, 'leads.csv'), [
    'createdAt,requestId,registrationId,name,phone,participantName,age,experience,groupId,groupDescription,consent,telegramStatus,telegramAttempts,coachId,coachName',
    '2026-11-20T10:00:00.000Z,sheet-req-0001,6f1c2c84-1b0a-4a55-9a3e-1f2b3c4d5e6f,Айгуль,\'+7 701 111 22 33,Дамир,9,beginner,children-mwf-0800,Дети · ПН СР ПТ · 08:00–09:00,TRUE,sent,1,erik,Раскулов Эрик Рустамович',
  ].join('\n'));
  writeFileSync(path.join(dir, 'events.csv'), [
    'createdAt,requestId,registrationId,eventId,eventTitle,name,gender,birthDate,ageOnEventDay,ageGroup,phone,distances,consent,telegramStatus,telegramAttempts',
    '2026-11-25T08:00:00.000Z,sheet-ev-0001,,leonidas-2027,LEONIDAS SWIM CUP 2027,Смирнов Олег,М,1985-06-01,41,40–49,87019998877,50 м вольный стиль; Эстафета 4×50 комплекс,TRUE,sent,1',
  ].join('\n'));
  const first = await importSheets(dir);
  assert.deepEqual([first.settings, first.leads, first.events], [1, 1, 1]);
  const again = await importSheets(dir);
  assert.deepEqual([again.leads, again.leadsSkipped, again.events, again.eventsSkipped], [0, 1, 0, 1]);
  const lead = (await pool.query("SELECT * FROM leads WHERE request_id = 'sheet-req-0001'")).rows[0];
  assert.equal(lead.phone, '+7 701 111 22 33');
  assert.equal(lead.telegram_status, 'imported');
  assert.equal(lead.group_id, null, 'старой группы нет — остаётся текстовое описание');
  assert.equal(lead.group_description, 'Дети · ПН СР ПТ · 08:00–09:00');
  const entry = (await pool.query("SELECT * FROM event_registrations WHERE request_id = 'sheet-ev-0001'")).rows[0];
  assert.deepEqual(entry.distances, ['free50', 'relayIm']);
  assert.deepEqual([entry.gender, entry.phone, entry.age_on_event_day], ['male', '+7 701 999 88 77', 41]);
  const site = await fetch(`${base}/api/public/bootstrap`).then(r => r.json());
  assert.equal(site.settings.childrenPrice, '16 000 ₸ / 8 занятий');
});

test('login is paused after repeated wrong passwords', { skip }, async () => {
  const attempt = password => fetch(`${base}/api/crm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'brute', password }) });
  for (let i = 0; i < 10; i++) assert.equal((await attempt('wrong-pass')).status, 401);
  assert.equal((await attempt('wrong-pass')).status, 429);
});

test('renewal: future-dated subscription is not current yet; a backdated visit is charged to the old one', { skip }, async () => {
  const owner = await session('owner', 'owner-test-pass');
  const p = (await owner('/participants', { method: 'POST', body: { full_name: 'Продление Тест', group_id: 'erik-adults-mwf-2100', subscription: { lessons_total: 8, starts_on: shift(-20) } } })).data.participant;
  await owner(`/participants/${p.id}/attend`, { method: 'POST', body: { date: shift(-10) } });
  const future = (await owner(`/participants/${p.id}/subscriptions`, { method: 'POST', body: { lessons_total: 12, starts_on: shift(5) } })).data.participant;
  assert.deepEqual([future.lessons_total, future.lessons_left], [8, 7], 'будущий абонемент ещё не текущий');
  const renewed = (await owner(`/participants/${p.id}/subscriptions`, { method: 'POST', body: { lessons_total: 12, starts_on: today() } })).data.participant;
  assert.deepEqual([renewed.lessons_total, renewed.lessons_left], [12, 12]);
  await owner(`/participants/${p.id}/attend`, { method: 'POST', body: { date: shift(-3) } });
  const card = (await owner(`/participants/${p.id}`)).data;
  const old = card.subscriptions.find(s => s.lessons_total === 8);
  assert.equal(old.attended, 2, 'отметка задним числом ушла в старый абонемент');
  assert.equal(card.participant.lessons_left, 12);
});

test('CRM log: one Telegram message per batch, visits folded per group, cursor kept until delivery', { skip }, async () => {
  const { flushCrmLog } = await import('../server/crm-log.mjs');
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '-100', TELEGRAM_LOG_CHAT_ID: '' });
  try {
    const sent = [];
    const ok = async (text, _fetch, chat) => { sent.push({ text, chat }); return true; };
    await flushCrmLog({ send: ok }); // догоняем всё, что сделали предыдущие тесты
    sent.length = 0;

    const owner = await session('owner', 'owner-test-pass');
    const make = name => owner('/participants', { method: 'POST', body: { full_name: name, group_id: 'erik-adults-mwf-2100', subscription: { lessons_total: 8, price: 20000 } } });
    const a = (await make('Журнал Первый')).data.participant;
    const b = (await make('Журнал Второй')).data.participant;
    for (const p of [a, b]) await owner(`/participants/${p.id}/attend`, { method: 'POST', body: { date: today() } });
    await owner('/payments', { method: 'POST', body: { participant_id: a.id, amount: 20000, method: 'kaspi' } });

    // Telegram недоступен: ничего не теряется, курсор стоит на месте.
    await assert.rejects(flushCrmLog({ send: async () => false }));
    assert.equal(await flushCrmLog({ send: ok }), 1, 'всё одним сообщением');
    const [{ text, chat }] = sent;
    assert.equal(chat, '-100', 'без TELEGRAM_LOG_CHAT_ID — в чат заявок');
    assert.match(text, /^📋 CRM · SPARTAN SWIM/);
    assert.match(text, /🔑 Вход в CRM: .+ \(владелец\)/);
    assert.match(text, /👤 Новый участник: Журнал Первый/);
    assert.match(text, /🎫 Абонемент на 8 занятий · 20\s000 ₸ · Журнал Второй/);
    assert.match(text, /✅ Отмечено посещений: 2 · Взрослые 21:00 · Пн\/Ср\/Пт · \d{2}\.\d{2}\.\d{4} — /);
    assert.match(text, /💰 Оплата 20\s000 ₸ \(Kaspi\) · Журнал Первый/);
    assert.equal(await flushCrmLog({ send: ok }), 0, 'повторно не шлётся');

    process.env.TELEGRAM_LOG_CHAT_ID = 'off';
    await owner(`/participants/${a.id}`, { method: 'PATCH', body: { comment: 'выключено' } });
    assert.equal(await flushCrmLog({ send: ok }), 0);
    process.env.TELEGRAM_LOG_CHAT_ID = '-200';
    await owner(`/participants/${a.id}`, { method: 'PATCH', body: { status: 'paused' } });
    await flushCrmLog({ send: ok });
    assert.equal(sent.at(-1).chat, '-200');
    assert.doesNotMatch(sent.at(-1).text, /комментарий/, 'пока журнал был выключен — не копится');
    assert.match(sent.at(-1).text, /✏️ Журнал Первый: статус → пауза/);
  } finally {
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', TELEGRAM_LOG_CHAT_ID: '' });
  }
});

test('CRM log: a lockout after password guessing is logged once', { skip }, async () => {
  const attempt = () => fetch(`${base}/api/crm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'guess', password: 'nope-nope' }) });
  for (let i = 0; i < 12; i++) await attempt();
  const rows = (await pool.query("SELECT details FROM audit_log WHERE action = 'user.login_blocked' AND details->>'login' = 'guess'")).rows;
  assert.equal(rows.length, 1);
});

test('CRM log rendering splits long batches under the Telegram limit', async () => {
  const { chunk } = await import('../server/crm-log.mjs');
  const lines = Array.from({ length: 200 }, (_, i) => `12:00 ✅ строка ${i} ${'x'.repeat(40)}`);
  const messages = chunk(lines);
  assert.ok(messages.length > 1);
  assert.ok(messages.every(m => m.length <= 3800 && m.startsWith('📋 CRM · SPARTAN SWIM')));
  assert.equal(messages.join('\n').match(/строка/g).length, 200);
  assert.deepEqual(chunk([]), []);
});
