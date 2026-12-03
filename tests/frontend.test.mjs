import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultSettings, normalizeSettings, defaultSchedule, defaultCoaches, normalizeCoaches, availableGroups, normalizeSchedule, groupLabel } from '../src/data.js';
import { validEndpoint, apiRequest } from '../src/api.js';

test('Settings use Kokshetau when missing or loaded from the previous Astana defaults', () => {
  assert.equal(defaultSettings.location, 'Кокшетау');
  for (const input of [undefined, null, {}, { location: '' }, { location: ' ' }, { location: 42 }, { location: 'Астана' }, { location: '  аСтАнА  ' }]) {
    assert.equal(normalizeSettings(input).location, 'Кокшетау');
  }
  for (const heroDescription of ['Плавание для детей и взрослых в Астане.', 'Школа плавания для детей и взрослых в Астане. От первого вдоха до уверенной техники.']) {
    const settings = normalizeSettings({ location: 'Астана', heroDescription });
    assert.equal(settings.location, 'Кокшетау');
    assert.equal(settings.heroDescription, defaultSettings.heroDescription);
    assert.match(settings.heroDescription, /в Кокшетау/);
  }
  const custom = { location: 'Кокшетау, бассейн клуба', heroDescription: 'Наше расписание и занятия', coachName: 'Имя от менеджера', contactNote: '', ignored: 'not public' };
  const settings = normalizeSettings(custom);
  for (const key of ['location', 'heroDescription', 'coachName', 'contactNote']) assert.equal(settings[key], custom[key]);
  assert.equal(normalizeSettings({ location: 'Алматы' }).location, 'Алматы');
  assert.equal(Object.hasOwn(settings, 'ignored'), false);
});

test('Coach schedule from the brief: every group is bound to a coach, Erik/Konstantin/Andrey', () => {
  assert.equal(defaultSchedule.length, 17);
  assert.ok(defaultSchedule.every(g => ['erik', 'konstantin', 'andrey'].includes(g.coachId)));
  const slots = (coach, audience, day) => defaultSchedule.filter(g => g.coachId === coach && g.audience === audience && g.days.includes(day)).map(g => `${g.start}-${g.end}`);
  assert.deepEqual(slots('erik', 'children', 'mon'), ['08:00-09:00', '19:00-20:00', '20:00-21:00']);
  assert.deepEqual(slots('erik', 'children', 'sat'), ['16:00-17:00', '19:00-20:00', '20:00-21:00']);
  assert.deepEqual(slots('erik', 'adults', 'mon'), ['08:00-09:00', '21:00-22:00']);
  assert.deepEqual(slots('konstantin', 'children', 'tue'), ['11:00-12:00', '18:00-19:00']);
  assert.deepEqual(slots('konstantin', 'adults', 'mon'), ['12:00-13:00', '13:00-13:45']);
  assert.deepEqual(slots('konstantin', 'adults', 'thu'), ['12:00-13:00', '20:00-21:00', '21:00-22:00']);
  assert.equal(defaultSchedule.find(g => g.end === '13:45').level, 'individual');
  assert.deepEqual(defaultSchedule.filter(g => g.coachId === 'andrey').map(g => `${g.audience} ${g.start}-${g.end}`), ['children 15:00-16:00', 'adults 15:00-16:00']);
  assert.equal(new Set(defaultSchedule.map(g => g.id)).size, 17);
});

test('Master and closed groups cannot appear in the public signup selector; individual can', () => {
  assert.equal(availableGroups(defaultSchedule, 'adults').length, 8);
  assert.ok(availableGroups(defaultSchedule, 'adults').some(g => g.level === 'individual'));
  assert.equal(availableGroups([{ ...defaultSchedule[0], level: 'master' }], 'children').length, 0);
  assert.equal(availableGroups(defaultSchedule.map(g => ({ ...g, active: false })), 'children').length, 0);
});

test('Remote schedule validation rejects invalid or ambiguous data, accepts intentional empty schedule', () => {
  assert.deepEqual(normalizeSchedule(defaultSchedule), defaultSchedule);
  assert.deepEqual(normalizeSchedule([]), []);
  for (const patch of [{ days: ['holiday'] }, { start: '25:00' }, { end: '07:00' }, { active: 'false' }, { level: 'unknown' }, { audience: 'everyone' }, { coachId: '../x' }]) {
    assert.throws(() => normalizeSchedule([{ ...defaultSchedule[0], ...patch }]));
  }
  assert.throws(() => normalizeSchedule([defaultSchedule[0], defaultSchedule[0]]));
  assert.equal(groupLabel(defaultSchedule[0]), 'Пн / Ср / Пт · 08:00–09:00');
});

test('Coach data preserves the supplied team and accepts the manager API contract', () => {
  assert.deepEqual(normalizeCoaches(defaultCoaches), defaultCoaches);
  assert.equal(defaultCoaches.filter(coach => coach.senior).length, 1);
  assert.equal(defaultCoaches.find(coach => coach.senior).name, 'Медхат Даиров');
  assert.equal(defaultCoaches.find(coach => coach.id === 'erik').name, 'Раскулов Эрик Рустамович');
  assert.deepEqual(normalizeCoaches([]), []);
  assert.equal(normalizeCoaches([{ ...defaultCoaches[1], id: 'Coach_01', image: '/images/PORTRAIT.AVIF' }])[0].id, 'Coach_01');
  assert.equal(normalizeCoaches([{ ...defaultCoaches[1], image: 'https://example.com/portrait.jpg' }])[0].image, 'https://example.com/portrait.jpg');
  for (const patch of [{ id: '../coach' }, { active: 'false' }, { senior: 1 }, { image: 'javascript:alert(1)' }, { image: '//example.com/image.jpg' }, { image: 'https://user:password@example.com/image.jpg' }, { image: '/images/../secret.png' }, { name: ' ' }]) {
    assert.throws(() => normalizeCoaches([{ ...defaultCoaches[1], ...patch }]));
  }
  assert.throws(() => normalizeCoaches([defaultCoaches[1], defaultCoaches[1]]));
});

test('Only deployed Google Apps Script HTTPS endpoints are accepted', () => {
  assert.equal(validEndpoint('https://script.google.com/macros/s/ABC-123_xyz/exec'), true);
  for (const url of ['', 'javascript:alert(1)', 'https://example.com/exec', 'https://script.google.com.evil.test/macros/s/ABC/exec', 'http://script.google.com/macros/s/ABC/exec', 'https://script.google.com/macros/s/ABC/dev']) {
    assert.equal(validEndpoint(url), false);
  }
});

test('POST uses text/plain to avoid CORS preflight and only accepts confirmed API success', async t => {
  const endpoint = 'https://script.google.com/macros/s/ABC/exec';
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url, options) => {
    assert.equal(options.headers['Content-Type'], 'text/plain;charset=UTF-8');
    assert.deepEqual(JSON.parse(options.body), { action: 'register' });
    return { ok: true, json: async () => ({ ok: true, notificationSent: false }) };
  };
  assert.equal((await apiRequest(endpoint, { action: 'register' }, { method: 'POST' })).ok, true);
  global.fetch = async () => ({ ok: true, json: async () => ({ ok: false, error: { message: 'Группа закрыта' } }) });
  await assert.rejects(apiRequest(endpoint, {}, { method: 'POST' }), /Группа закрыта/);
  global.fetch = async () => ({ ok: true, json: async () => { throw new Error(); } });
  await assert.rejects(apiRequest(endpoint, {}, { method: 'POST' }), /не ответил/);
  global.fetch = async () => ({ ok: false });
  await assert.rejects(apiRequest(endpoint, {}, { method: 'POST' }), /недоступен/);
});

test('LEONIDAS SWIM CUP data matches the regulations and the Apps Script contract', async () => {
  const { leonidasCup, distanceGroups, ageOnDate, ageGroupFor, registrationOpen, distanceLabel } = await import('../src/events-data.js');
  const ids = distanceGroups.flatMap(group => group.items.map(item => item.id));
  assert.equal(ids.length, 14);
  assert.equal(new Set(ids).size, 14);
  assert.equal(ids.some(id => id.startsWith('im')), false);
  const backend = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  for (const id of ids) assert.ok(backend.includes(` ${id}: '`), id);
  assert.equal(leonidasCup.date, '2027-01-03');
  assert.ok(backend.includes(`registrationCloses: '${leonidasCup.registrationCloses}'`));
  assert.equal(ageOnDate('1990-01-04', leonidasCup.date), 36);
  assert.equal(ageOnDate('1990-01-03', leonidasCup.date), 37);
  assert.equal(ageOnDate('1990-02-30', leonidasCup.date), '');
  assert.equal(ageGroupFor(19), null);
  assert.deepEqual([20, 29, 30, 49, 50, 80].map(age => ageGroupFor(age).id), ['20-29', '20-29', '30-39', '40-49', '50+', '50+']);
  assert.equal(registrationOpen(leonidasCup, new Date('2026-12-27T18:00:00Z')), true);
  assert.equal(registrationOpen(leonidasCup, new Date('2026-12-27T19:00:01Z')), false);
  assert.equal(distanceLabel('relayIm'), 'Эстафеты 4 × 50 м: Комплексное плавание, 200 м');
});
