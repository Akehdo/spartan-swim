/** Общие помощники CRM: DOM без innerHTML, запросы к API, модальные окна, форматирование. */

export function h(tag, attrs = {}, ...children) {
  const el = tag === 'svg-icon' ? icon(attrs.name, attrs.class) : document.createElement(tag);
  if (tag === 'svg-icon') return el;
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'value' && 'value' in el) el.value = value;
    else if (key === 'checked' || key === 'selected' || key === 'disabled' || key === 'required' || key === 'hidden') el[key] = Boolean(value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  return el;
}

/** Как replaceChildren, но пропускает null/false и разворачивает массивы. */
export function setChildren(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function icon(name, className = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export class ApiError extends Error {
  constructor(status, error) {
    super(error?.message || 'Ошибка запроса.');
    this.status = status;
    this.code = error?.code;
    this.info = error || {};
  }
}

export async function api(path, { method = 'GET', body, query } = {}) {
  const url = new URL(`/api/crm${path}`, location.origin);
  for (const [key, value] of Object.entries(query || {})) if (value !== '' && value !== undefined && value !== null) url.searchParams.set(key, value);
  let response;
  try {
    response = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, { code: 'OFFLINE', message: 'Нет связи с сервером — действие не сохранено. Проверьте интернет и повторите.' });
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok === false) {
    if (response.status === 401 && path !== '/login') window.dispatchEvent(new CustomEvent('crm:logout'));
    throw new ApiError(response.status, data?.error || { message: 'Сервер не ответил. Повторите попытку.' });
  }
  return data;
}

export function toast(message, kind = '') {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind}` }, message);
  box.append(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 6000 : 3500);
}

export function showError(error) {
  toast(error?.message || 'Ошибка. Повторите попытку.', 'bad');
}

/* ---------- Модальное окно ---------- */

const modal = () => document.getElementById('modal');

export function openModal(title, body, { size = '' } = {}) {
  const dialog = modal();
  dialog.className = `modal ${size}`;
  dialog.replaceChildren(
    h('div', { class: 'modal-head' }, h('h2', { id: 'modal-title' }, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Закрыть', onclick: closeModal }, icon('close'))),
    h('div', { class: 'modal-body' }, body),
  );
  if (!dialog.open) dialog.showModal();
  document.body.classList.add('dialog-open');
  dialog.querySelector('input:not([type=hidden]), select, textarea')?.focus();
  return dialog;
}

export function closeModal() {
  const dialog = modal();
  if (dialog.open) dialog.close();
}

document.addEventListener('DOMContentLoaded', () => {
  modal().addEventListener('close', () => document.body.classList.remove('dialog-open'));
  modal().addEventListener('click', event => { if (event.target === modal()) closeModal(); });
});

/** Подтверждение; с opts.input — запрашивает текст (например, причину). Возвращает true/строку или null. */
export function ask(title, message, { confirmLabel = 'Подтвердить', danger = false, input = null } = {}) {
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (done) return; done = true; resolve(value); closeModal(); };
    const field = input ? h(input.multiline ? 'textarea' : 'input', { class: 'input', placeholder: input.placeholder || '', required: input.required, maxlength: 300 }) : null;
    const error = h('p', { class: 'form-error', hidden: true });
    const form = h('form', { class: 'form', onsubmit: event => {
      event.preventDefault();
      if (field && input.required && field.value.trim().length < 2) { error.textContent = 'Укажите причину.'; error.hidden = false; return; }
      finish(field ? field.value.trim() : true);
    } },
    h('p', {}, message),
    field && h('label', { class: 'field' }, h('span', {}, input.label || 'Комментарий'), field),
    error,
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn btn-line', onclick: () => finish(null) }, 'Отмена'),
      h('button', { type: 'submit', class: `btn ${danger ? 'btn-danger' : 'btn-dark'}` }, confirmLabel)));
    const dialog = openModal(title, form, { size: 'small' });
    dialog.addEventListener('close', () => { if (!done) { done = true; resolve(null); } }, { once: true });
  });
}

/* ---------- Поля форм ---------- */

export function field(label, control, { required = false, hint = '' } = {}) {
  return h('label', { class: 'field' }, h('span', {}, label, required && h('em', {}, ' *')), control, hint && h('span', { class: 'hint' }, hint));
}

export function input(name, value = '', attrs = {}) {
  return h('input', { class: 'input', name, value: value ?? '', ...attrs });
}

export function select(name, options, value = '', attrs = {}) {
  return h('select', { class: 'input', name, ...attrs },
    options.map(([optionValue, label]) => h('option', { value: optionValue, selected: String(optionValue) === String(value ?? '') }, label)));
}

export function formData(form) {
  const data = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'checkbox' && el.dataset.multi) { (data[el.name] ||= []); if (el.checked) data[el.name].push(el.value); }
    else if (el.type === 'checkbox') data[el.name] = el.checked;
    else data[el.name] = el.value;
  }
  return data;
}

/** Отправка формы с блокировкой кнопки и выводом ошибки в форме. */
export function bindSubmit(form, handler) {
  const error = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  form.querySelector('.form-actions')?.before(error);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    error.hidden = true;
    button.disabled = true;
    try { await handler(formData(form)); }
    catch (err) { error.textContent = err.message; error.hidden = false; }
    finally { button.disabled = false; }
  });
  return form;
}

/* ---------- Форматирование ---------- */

export const DAY = { mon: 'Пн', tue: 'Вт', wed: 'Ср', thu: 'Чт', fri: 'Пт', sat: 'Сб', sun: 'Вс' };
export const DAYS = Object.keys(DAY);
export const PAYMENT = { paid: 'Оплачено', pending: 'Ожидает оплаты', debt: 'Задолженность', trial: 'Пробное занятие', free: 'Бесплатно' };
export const PAYMENT_TONE = { paid: 'ok', pending: 'warn', debt: 'bad', trial: 'info', free: 'info' };
export const STATUS = { active: 'Активен', paused: 'Приостановлен', left: 'Ушёл' };
export const STATUS_TONE = { active: 'ok', paused: 'warn', left: '' };
export const METHOD = { cash: 'Наличные', card: 'Карта', kaspi: 'Kaspi', transfer: 'Перевод', other: 'Другое' };
export const ROLE = { owner: 'Владелец', admin: 'Администратор', coach: 'Тренер' };

export const fmtDate = value => value ? String(value).slice(0, 10).split('-').reverse().join('.') : '—';
export const fmtDateTime = value => value ? new Date(value).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
export const fmtMoney = value => `${Number(value || 0).toLocaleString('ru-RU')} ₸`;
export const groupTime = g => g ? `${g.start_time}–${g.end_time}` : '';
export const groupDays = g => g?.days?.map(day => DAY[day]).join(' / ') || '';
export const groupLabel = g => g ? `${g.name || g.id} · ${groupDays(g)}` : '—';

export const badge = (text, tone = '') => h('span', { class: `badge ${tone}` }, text);
export const paymentBadge = status => badge(PAYMENT[status] || status, PAYMENT_TONE[status]);
export const statusBadge = status => badge(STATUS[status] || status, STATUS_TONE[status]);

export function leftTone(p) {
  if (!p.has_subscription) return '';
  if (p.lessons_left <= 0) return 'bad';
  if (p.lessons_left <= 2) return 'warn';
  return '';
}

/** Предупреждения из ТЗ: остаток 1–2, ноль, истечение срока, заморозка. */
export function balanceWarnings(p, today) {
  const out = [];
  if (p.status === 'left') return out;
  if (!p.has_subscription && !['trial', 'free'].includes(p.payment_status)) out.push(['bad', 'Нет абонемента']);
  else if (p.has_subscription && p.lessons_left <= 0) out.push(['bad', 'Абонемент закончился']);
  else if (p.has_subscription && p.lessons_left <= 2) out.push(['warn', `Осталось ${p.lessons_left} ${plural(p.lessons_left, 'занятие', 'занятия', 'занятий')}`]);
  if (p.ends_on && p.ends_on < today) out.push(['bad', `Срок истёк ${fmtDate(p.ends_on)}`]);
  else if (p.ends_on && daysBetween(today, p.ends_on) <= 7) out.push(['warn', `Действует до ${fmtDate(p.ends_on)}`]);
  if (p.frozen_until) out.push(['info', `Заморожен до ${fmtDate(p.frozen_until)}`]);
  return out;
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

export function plural(n, one, few, many) {
  const mod10 = Math.abs(n) % 10;
  const mod100 = Math.abs(n) % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function phoneLinks(phone) {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '8') digits = `7${digits.slice(1)}`;
  return h('span', { class: 'contact-links' },
    h('a', { class: 'btn btn-line btn-sm', href: `tel:+${digits}` }, icon('phone'), 'Позвонить'),
    h('a', { class: 'btn btn-line btn-sm', href: `https://wa.me/${digits}`, target: '_blank', rel: 'noopener' }, icon('chat'), 'WhatsApp'));
}

export function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function debounce(fn, ms = 250) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

export function download(path, query) {
  const url = new URL(`/api/crm${path}`, location.origin);
  for (const [key, value] of Object.entries(query || {})) if (value) url.searchParams.set(key, value);
  const link = h('a', { href: url.href, download: '' });
  document.body.append(link);
  link.click();
  link.remove();
}
