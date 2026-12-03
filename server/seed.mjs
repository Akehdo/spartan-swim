/**
 * Начальные данные: тексты сайта, тренеры, 15 групп расписания, направления и владелец CRM.
 * Повторный запуск ничего не перезаписывает — добавляет только отсутствующее.
 * Демо-участники: node server/seed.mjs --demo
 */
import { hashPassword, validPassword } from './auth.mjs';
import { migrate, one, pool, query, tx } from './db.mjs';
import { defaultCoaches, defaultSchedule, defaultSettings } from '../src/data.js';

const extraSettings = {
  childrenTitle: 'Уверенность в воде.', childrenDescription: 'Знакомимся с водой, учимся дышать и осваиваем технику.',
  adultsTitle: 'Свобода движения.', adultsDescription: 'Учимся плавать с нуля или совершенствуем технику.',
  childrenPrice: '', adultsPrice: '',
};

export async function seed({ demo = false } = {}) {
  await migrate();
  await tx(async client => {
    for (const [key, value] of Object.entries({ ...defaultSettings, ...extraSettings })) {
      await client.query('INSERT INTO settings(key, value) VALUES ($1,$2) ON CONFLICT DO NOTHING', [key, value]);
    }
    for (const [index, coach] of defaultCoaches.entries()) {
      await client.query(`INSERT INTO coaches(id, name, role, image, senior, active, sort) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [coach.id, coach.name, coach.role, coach.image, coach.senior, coach.active, index]);
    }
    for (const name of ['Плавание', 'ОФП', 'Бег']) await client.query('INSERT INTO directions(name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    const swim = await one("SELECT id FROM directions WHERE name = 'Плавание'", [], client);
    for (const [index, group] of defaultSchedule.entries()) {
      const name = `${group.audience === 'children' ? 'Дети' : 'Взрослые'} ${group.start}${group.level === 'master' ? ' · Мастер' : group.level === 'individual' ? ' · Индивидуально' : ''}`;
      await client.query(`INSERT INTO groups(id, name, audience, direction_id, coach_id, days, start_time, end_time, level, active, sort, capacity)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [group.id, name, group.audience, swim.id, group.coachId, group.days, group.start, group.end, group.level, group.active, index, group.level === 'individual' ? 1 : null]);
    }
    const hasOwner = await one("SELECT 1 FROM users WHERE role = 'owner'", [], client);
    if (!hasOwner) {
      const login = (process.env.OWNER_LOGIN || 'owner').toLowerCase();
      const password = process.env.OWNER_PASSWORD;
      if (!validPassword(password)) throw new Error('Задайте OWNER_PASSWORD (минимум 8 символов) в .env перед первым запуском.');
      await client.query("INSERT INTO users(login, name, password_hash, role, coach_id, can_view_finance) VALUES ($1, 'Медхат Даиров', $2, 'owner', 'medhat', true)", [login, await hashPassword(password)]);
      console.log(`Создан владелец CRM: логин «${login}», пароль из OWNER_PASSWORD.`);
    }
  });
  if (demo) await seedDemo();
}

async function seedDemo() {
  if ((await one('SELECT count(*)::int AS n FROM participants')).n > 0) { console.log('Участники уже есть — демо-данные не добавлены.'); return; }
  const owner = await one("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1");
  const groups = await query("SELECT * FROM groups WHERE level = 'all' AND active ORDER BY sort");
  const kids = ['Иванов Иван', 'Петрова Анна', 'Сейткали Алихан', 'Ким Дарина', 'Нурланов Арсен', 'Жумабекова Айгерим', 'Смирнов Матвей', 'Ахметова Сабина'];
  const adults = ['Абдрахманов Ерлан', 'Козлова Ольга', 'Туребаев Нурсултан', 'Белова Марина'];
  const today = new Date();
  const iso = days => new Date(today.getTime() + days * 86400000).toISOString().slice(0, 10);
  await tx(async client => {
    for (const [index, name] of [...kids, ...adults].entries()) {
      const adult = index >= kids.length;
      const group = groups.filter(g => g.audience === (adult ? 'adults' : 'children'))[index % 3];
      const birth = adult ? `198${index % 10}-0${(index % 9) + 1}-15` : `201${5 + (index % 4)}-0${(index % 9) + 1}-10`;
      const status = index === 5 ? 'paused' : 'active';
      const paymentStatus = ['paid', 'paid', 'pending', 'paid', 'debt', 'paid', 'trial', 'paid', 'paid', 'pending', 'paid', 'paid'][index];
      const p = await one(`INSERT INTO participants(full_name, birth_date, phone, parent_name, direction_id, coach_id, group_id, payment_status, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [name, birth, `+7 707 ${String(100 + index).padStart(3, '0')} ${10 + index} ${20 + index}`, adult ? '' : 'Родитель', group.direction_id, group.coach_id, group.id, paymentStatus, status], client);
      if (paymentStatus === 'trial') continue;
      const lessons = index % 2 ? 8 : 12;
      const price = lessons === 8 ? 24000 : 32000;
      const sub = await one('INSERT INTO subscriptions(participant_id, lessons_total, price, starts_on, ends_on, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [p.id, lessons, price, iso(-25), iso(index === 3 ? 3 : 20), owner.id], client);
      if (paymentStatus === 'paid') await client.query("INSERT INTO payments(participant_id, subscription_id, amount, paid_on, method, created_by) VALUES ($1,$2,$3,$4,$5,$6)", [p.id, sub.id, price, iso(-25), index % 3 ? 'kaspi' : 'cash', owner.id]);
      const visits = [2, 8, 5, 7, 12, 1, 0, 6, 4, 10, 3, 11][index];
      for (let i = 0; i < Math.min(visits, lessons); i++) {
        await client.query('INSERT INTO attendance(participant_id, subscription_id, group_id, session_date, created_by) VALUES ($1,$2,$3,$4,$5)', [p.id, sub.id, group.id, iso(-24 + i * 2), owner.id]);
      }
    }
    await client.query(`INSERT INTO leads(request_id, name, phone, participant_name, age, experience, group_id, group_description, coach_id, telegram_status)
      VALUES ('demo-lead-0001', 'Ержан', '+7 701 555 12 34', 'Тимур', 8, 'beginner', $1, $2, $3, 'not_configured')`, [groups[0].id, 'Дети · ПН СР ПТ · 08:00–09:00', groups[0].coach_id]);
  });
  console.log('Добавлены демо-участники, абонементы, оплаты, посещения и заявка.');
}

if (import.meta.main) {
  try {
    await seed({ demo: process.argv.includes('--demo') });
    console.log('База готова.');
  } finally {
    await pool.end();
  }
}
