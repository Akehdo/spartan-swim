import { fail } from './http.mjs';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_LABELS = { mon: 'ПН', tue: 'ВТ', wed: 'СР', thu: 'ЧТ', fri: 'ПТ', sat: 'СБ', sun: 'ВС' };

export function text(value, max, { field = 'Поле', min = 0, optional = false } = {}) {
  if ((value === undefined || value === null) && optional) return '';
  if (typeof value !== 'string' || value.length > max) fail(400, 'INVALID_FIELD', `${field}: проверьте значение.`);
  const clean = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (clean.length < min) fail(400, 'INVALID_FIELD', `${field}: заполните поле.`);
  return clean;
}

export function int(value, { field = 'Число', min = -Infinity, max = Infinity, optional = false } = {}) {
  if ((value === undefined || value === null || value === '') && optional) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) fail(400, 'INVALID_FIELD', `${field}: укажите целое число${Number.isFinite(min) ? ` от ${min}` : ''}${Number.isFinite(max) ? ` до ${max}` : ''}.`);
  return number;
}

export function money(value, { field = 'Сумма', optional = false } = {}) {
  if ((value === undefined || value === null || value === '') && optional) return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100_000_000) fail(400, 'INVALID_FIELD', `${field}: укажите сумму.`);
  return Math.round(number * 100) / 100;
}

export function date(value, { field = 'Дата', optional = false } = {}) {
  if ((value === undefined || value === null || value === '') && optional) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  const parsed = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  if (!parsed || parsed.getUTCDate() !== +match[3] || parsed.getUTCMonth() !== +match[2] - 1 || +match[1] < 1900 || +match[1] > 2100) {
    fail(400, 'INVALID_DATE', `${field}: укажите дату.`);
  }
  return String(value);
}

export function oneOf(value, options, field = 'Значение') {
  if (!options.includes(value)) fail(400, 'INVALID_FIELD', `${field}: выберите из списка.`);
  return value;
}

export function bool(value) {
  return value === true;
}

export function phone(value, { optional = false } = {}) {
  const raw = text(value ?? '', 40, { field: 'Телефон' });
  if (!raw && optional) return '';
  if (!/^[+\d\s()-]+$/.test(raw) || raw.replace(/\D/g, '').length < 10 || raw.replace(/\D/g, '').length > 15) {
    fail(400, 'INVALID_PHONE', 'Проверьте номер телефона: от 10 до 15 цифр.');
  }
  return formatPhone(raw);
}

/** Единый вид: +7 707 000 00 00. Совпадает с formatPhone_ в Apps Script. */
export function formatPhone(value) {
  let digits = String(value).replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '8' || digits[0] === '7')) digits = digits.slice(1);
  else if (!(digits.length === 10 && digits[0] === '7')) return String(value).trim();
  return `+7 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 8)} ${digits.slice(8, 10)}`;
}

export function whatsappNumber(value) {
  const digits = String(value).replace(/\D/g, '');
  return digits.length === 11 && digits[0] === '8' ? `7${digits.slice(1)}` : digits;
}

export function time(value, field = 'Время') {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match || +match[1] > 23 || +match[2] > 59) fail(400, 'INVALID_TIME', `${field}: укажите время ЧЧ:ММ.`);
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

export function days(value) {
  if (!Array.isArray(value) || !value.length || value.some(day => !DAYS.includes(day))) fail(400, 'INVALID_DAYS', 'Выберите дни недели.');
  return DAYS.filter(day => value.includes(day));
}

export function slug(value, field = 'ID') {
  const clean = text(value, 80, { field, min: 1 });
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(clean)) fail(400, 'INVALID_ID', `${field}: только латиница, цифры, «-» и «_».`);
  return clean;
}

export function coachImage(value) {
  const clean = text(value ?? '', 2000, { field: 'Фото' });
  if (!clean || /^\/images\/[a-zA-Z0-9_-]+\.(?:png|jpe?g|webp|avif)$/i.test(clean)) return clean;
  try {
    const url = new URL(clean);
    if (url.protocol === 'https:' && !url.username && !url.password) return clean;
  } catch { /* fall through */ }
  fail(400, 'INVALID_IMAGE', 'Фото: путь /images/… или https-ссылка.');
}

export function describeGroup(group) {
  return `${group.audience === 'children' ? 'Дети' : 'Взрослые'} · ${group.days.map(day => DAY_LABELS[day]).join(' ')} · ${group.start_time}–${group.end_time}`;
}

/** Дата «сегодня» по Кокшетау (UTC+5). */
export function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
