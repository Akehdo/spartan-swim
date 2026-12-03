/**
 * Перенос данных из Google Таблицы (прежний вариант на Apps Script) в Postgres.
 *
 * В Google Таблице для каждого листа: Файл → Скачать → CSV. Сохраните в папку import/:
 *   settings.csv — лист «Настройки» (key, value): тексты и контакты сайта;
 *   leads.csv    — лист «Заявки»: заявки на запись;
 *   events.csv   — лист «Турнир — заявки»: регистрации на турнир.
 * Любой файл можно не класть. Расписание и тренеров не переносим: они ведутся в CRM.
 *
 * Запуск на VPS:
 *   docker compose run --rm -v ./import:/import:ro app node server/import-sheets.mjs /import
 * Повторный запуск не создаёт дублей (по requestId). Telegram по перенесённым заявкам не шлётся.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { one, pool, query, tx } from './db.mjs';
import { parseCsv } from './csv.mjs';
import { formatPhone } from './validate.mjs';
import { PUBLIC_SETTING_KEYS } from './public-api.mjs';
import { ageGroupFor, ageOnDate, leonidasCup } from '../src/events-data.js';

// Названия дистанций так, как их писал Apps Script (EVENTS в google-apps-script/Code.gs).
const SHEET_DISTANCES = {
  '50 м вольный стиль': 'free50', '50 м на спине': 'back50', '50 м брасс': 'breast50', '50 м баттерфляй': 'fly50',
  '50 м вольный стиль (ласты)': 'free50f', '50 м на спине (ласты)': 'back50f', '50 м брасс (ласты)': 'breast50f', '50 м баттерфляй (ласты)': 'fly50f',
  '200 м вольный стиль': 'free200', '200 м вольный стиль (ласты)': 'free200f', '400 м вольный стиль': 'free400', '400 м вольный стиль (ласты)': 'free400f',
  'Эстафета 4×50 вольный стиль': 'relayFree', 'Эстафета 4×50 комплекс': 'relayIm',
};

/** Строки CSV как объекты по заголовкам первой строки. Снимает апостроф защиты от формул. */
function readSheet(file) {
  const rows = parseCsv(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(row => Object.fromEntries(headers.map((h, i) => [h, String(row[i] ?? '').replace(/^'(?=\s*[=+\-@])/, '').trim()])));
}

const isoDate = value => {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
};
const timestamp = value => { const d = new Date(value); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const uuid = value => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null);

export async function importSheets(dir, { leadStatus = 'contacted' } = {}) {
  const report = { settings: 0, leads: 0, leadsSkipped: 0, events: 0, eventsSkipped: 0, warnings: [] };
  const file = name => { const full = path.join(dir, name); return existsSync(full) ? full : null; };

  await tx(async client => {
    if (file('settings.csv')) {
      for (const row of readSheet(file('settings.csv'))) {
        if (!PUBLIC_SETTING_KEYS.includes(row.key)) continue;
        await client.query('INSERT INTO settings(key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [row.key, row.value.slice(0, 2000)]);
        report.settings++;
      }
    }

    if (file('leads.csv')) {
      const groups = new Set((await query('SELECT id FROM groups', [], client)).map(r => r.id));
      const coaches = new Set((await query('SELECT id FROM coaches', [], client)).map(r => r.id));
      for (const [index, row] of readSheet(file('leads.csv')).entries()) {
        if (!row.name || !row.phone) continue;
        const requestId = row.requestId || `sheet-lead-${index + 2}`;
        const age = Number.parseInt(row.age, 10);
        const inserted = await one(`INSERT INTO leads(id, request_id, name, phone, participant_name, age, experience, group_id, group_description, coach_id, status, note, telegram_status, telegram_attempts, created_at)
          VALUES (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'imported', 0, coalesce($13::timestamptz, now()))
          ON CONFLICT DO NOTHING RETURNING id`, [
          uuid(row.registrationId), requestId, row.name.slice(0, 100), formatPhone(row.phone), (row.participantName || row.name).slice(0, 100),
          Number.isInteger(age) && age > 0 && age <= 100 ? age : null, row.experience === 'confident' ? 'confident' : 'beginner',
          groups.has(row.groupId) ? row.groupId : null, row.groupDescription || '', coaches.has(row.coachId) ? row.coachId : null,
          leadStatus, `Перенесено из Google Таблицы${row.coachName ? `. Пожелание по тренеру: ${row.coachName}` : ''}`, timestamp(row.createdAt),
        ], client);
        if (inserted) report.leads++; else report.leadsSkipped++;
      }
    }

    if (file('events.csv')) {
      for (const [index, row] of readSheet(file('events.csv')).entries()) {
        if (!row.name || !row.phone) continue;
        const birthDate = isoDate(row.birthDate);
        const age = birthDate ? ageOnDate(birthDate, leonidasCup.date) : '';
        if (!birthDate || age === '') { report.warnings.push(`events.csv, строка ${index + 2}: не распознана дата рождения «${row.birthDate}» — пропущено`); continue; }
        const labels = row.distances.split(';').map(s => s.trim()).filter(Boolean);
        const distances = labels.map(label => SHEET_DISTANCES[label] || label);
        labels.filter(label => !SHEET_DISTANCES[label]).forEach(label => report.warnings.push(`events.csv, строка ${index + 2}: дистанция «${label}» сохранена текстом`));
        const inserted = await one(`INSERT INTO event_registrations(id, request_id, event_id, event_title, name, gender, birth_date, age_on_event_day, age_group, phone, distances, telegram_status, created_at)
          VALUES (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'imported', coalesce($12::timestamptz, now()))
          ON CONFLICT DO NOTHING RETURNING id`, [
          uuid(row.registrationId), row.requestId || `sheet-event-${index + 2}`, row.eventId || leonidasCup.id, row.eventTitle || leonidasCup.title,
          row.name.slice(0, 120), /^(м|male)$/i.test(row.gender) ? 'male' : 'female', birthDate, age,
          row.ageGroup || ageGroupFor(age)?.label.replace(' лет', '') || '', formatPhone(row.phone), distances, timestamp(row.createdAt),
        ], client);
        if (inserted) report.events++; else report.eventsSkipped++;
      }
    }

    await client.query(`INSERT INTO audit_log(action, entity, details) VALUES ('import.google_sheets', 'import', $1)`, [JSON.stringify({ settings: report.settings, leads: report.leads, events: report.events })]);
  });
  return report;
}

if (import.meta.main) {
  const dir = process.argv[2] || 'import';
  try {
    if (!existsSync(dir)) throw new Error(`Папка ${dir} не найдена. Положите туда settings.csv, leads.csv, events.csv.`);
    const status = process.argv.includes('--leads-new') ? 'new' : 'contacted';
    const r = await importSheets(dir, { leadStatus: status });
    console.log(`Тексты сайта: ${r.settings}`);
    console.log(`Заявки: добавлено ${r.leads}, уже были ${r.leadsSkipped} (статус «${status === 'new' ? 'Новая' : 'Связались'}»)`);
    console.log(`Турнир: добавлено ${r.events}, уже были ${r.eventsSkipped}`);
    r.warnings.forEach(w => console.log(`Внимание: ${w}`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
