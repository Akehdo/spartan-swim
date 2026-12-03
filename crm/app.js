import { api, ask, h, icon, showError, toast, ROLE } from './ui.js';
import { viewDashboard, viewParticipants, viewParticipant, viewGroups, viewRoster, viewAttendance } from './views-main.js';
import { viewPayments, viewCoaches, viewReports, viewLeads, viewSettings } from './views-admin.js';

/** Общее состояние: текущий пользователь, его права и справочники. */
export const ctx = { user: null, permissions: {}, coaches: [], groups: [], directions: [], today: '', counts: {} };

const app = document.getElementById('app');

export async function loadContext() {
  const me = await api('/me');
  Object.assign(ctx, me);
  return ctx;
}

/* ---------- Маршруты ---------- */

const NAV = [
  { path: '/', label: 'Главная', icon: 'home', view: viewDashboard },
  { path: '/attendance', label: 'Посещаемость', icon: 'check', view: viewAttendance, tab: 'Отметить' },
  { path: '/participants', label: 'Участники', icon: 'people', view: viewParticipants },
  { path: '/groups', label: 'Группы', icon: 'wave', view: viewGroups },
  { path: '/payments', label: 'Оплаты', icon: 'card', view: viewPayments, when: p => p.finance },
  { path: '/leads', label: 'Заявки с сайта', icon: 'inbox', view: viewLeads, when: p => p.manageParticipants, badge: () => (ctx.counts.new_leads || 0) + (ctx.counts.new_event_registrations || 0) },
  { path: '/coaches', label: 'Тренеры', icon: 'whistle', view: viewCoaches },
  { path: '/reports', label: 'Отчёты', icon: 'chart', view: viewReports },
  { path: '/settings', label: 'Настройки', icon: 'gear', view: viewSettings, when: p => p.manageSystem },
];

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, search = ''] = raw.split('?');
  return { path: path || '/', query: Object.fromEntries(new URLSearchParams(search)) };
}

export function go(path, query = {}) {
  const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== '' && v != null)).toString();
  const next = `#${path}${search ? `?${search}` : ''}`;
  if (location.hash === next) render(); else location.hash = next;
}

/** Обновляет query текущей страницы без перерисовки (фильтры). */
export function setQuery(query) {
  const { path } = parseHash();
  const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== '' && v != null)).toString();
  history.replaceState(null, '', `#${path}${search ? `?${search}` : ''}`);
}

function resolve(path) {
  let match;
  if ((match = /^\/participants\/(\d+)$/.exec(path))) return { view: viewParticipant, params: { id: match[1] }, nav: '/participants' };
  if ((match = /^\/groups\/([\w-]+)$/.exec(path))) return { view: viewRoster, params: { id: match[1] }, nav: '/attendance' };
  const item = NAV.find(entry => entry.path === path && (!entry.when || entry.when(ctx.permissions)));
  return item ? { view: item.view, params: {}, nav: item.path } : null;
}

let renderToken = 0;
export async function render() {
  if (!ctx.user) return renderLogin();
  const { path, query } = parseHash();
  const route = resolve(path) || resolve('/');
  const token = ++renderToken;
  const main = h('main', { class: 'main', id: 'main' }, h('div', { class: 'loading' }, 'Загрузка…'));
  app.replaceChildren(layout(route.nav, main));
  try {
    const content = await route.view({ ...route.params, query });
    if (token !== renderToken) return;
    main.replaceChildren(content);
    window.scrollTo(0, 0);
  } catch (error) {
    if (token !== renderToken) return;
    main.replaceChildren(h('div', { class: 'panel panel-pad' }, h('p', {}, error.message), h('button', { class: 'btn btn-dark', style: 'margin-top:14px', onclick: render }, 'Повторить')));
  }
}

function layout(current, main) {
  const items = NAV.filter(entry => !entry.when || entry.when(ctx.permissions));
  const link = (entry, cls = '') => {
    const count = entry.badge?.();
    return h('a', { href: `#${entry.path}`, class: cls, 'aria-current': entry.path === current ? 'page' : null }, icon(entry.icon), h('span', {}, entry.label), count ? h('span', { class: 'badge' }, count) : null);
  };
  const tabItems = ['/', '/attendance', '/participants', '/groups'].map(path => items.find(entry => entry.path === path));
  return h('div', { class: 'layout' },
    h('aside', { class: 'sidebar' },
      h('a', { class: 'brand', href: '#/' }, icon('spartan'), h('span', { class: 'brand-text' }, h('b', {}, 'SPARTAN'), ' ', h('span', {}, 'SWIM'), h('span', { class: 'brand-sub' }, 'УЧЁТ КЛУБА'))),
      h('nav', { class: 'nav', 'aria-label': 'Разделы' }, items.map(entry => link(entry))),
      h('div', { class: 'sidebar-foot' },
        h('div', { class: 'who' }, ctx.user.name), h('div', { class: 'role' }, ROLE[ctx.user.role]),
        h('button', { type: 'button', onclick: changePassword }, icon('gear'), 'Сменить пароль'), h('br'),
        h('button', { type: 'button', onclick: logout }, icon('logout'), 'Выйти'), h('br'),
        h('a', { href: '/', target: '_blank', rel: 'noopener' }, 'Открыть сайт ↗'))),
    main,
    h('nav', { class: 'tabbar', 'aria-label': 'Разделы' },
      tabItems.map(entry => h('a', { href: `#${entry.path}`, 'aria-current': entry.path === current ? 'page' : null }, icon(entry.icon), entry.tab || entry.label)),
      h('button', { type: 'button', 'aria-current': tabItems.some(e => e.path === current) ? null : 'page', onclick: () => moreMenu(items.filter(entry => !tabItems.includes(entry))) }, icon('more'), 'Ещё')));
}

async function moreMenu(items) {
  const { openModal, closeModal } = await import('./ui.js');
  openModal('Разделы', h('div', { class: 'stack' },
    h('ul', { class: 'list panel' }, items.map(entry => h('li', {}, h('a', { class: 'title grow', href: `#${entry.path}`, onclick: closeModal, style: 'display:flex;gap:12px;align-items:center' }, icon(entry.icon), entry.label, entry.badge?.() ? h('span', { class: 'badge bronze' }, entry.badge()) : null)))),
    h('p', { class: 'muted small' }, `${ctx.user.name} · ${ROLE[ctx.user.role]}`),
    h('div', { class: 'page-actions' },
      h('button', { class: 'btn btn-line', onclick: () => { closeModal(); changePassword(); } }, 'Сменить пароль'),
      h('button', { class: 'btn btn-line', onclick: () => { closeModal(); logout(); } }, icon('logout'), 'Выйти'),
      h('a', { class: 'btn btn-ghost', href: '/', target: '_blank' }, 'Открыть сайт ↗'))));
}

/* ---------- Вход и выход ---------- */

function renderLogin(message = '') {
  const error = h('p', { class: 'form-error', hidden: !message, role: 'alert' }, message);
  const form = h('form', { class: 'form' },
    h('div', { class: 'eyebrow' }, 'Вход для сотрудников'),
    h('h2', {}, 'CRM клуба'),
    h('label', { class: 'field' }, h('span', {}, 'Логин'), h('input', { class: 'input', name: 'login', autocomplete: 'username', required: true, autocapitalize: 'none' })),
    h('label', { class: 'field' }, h('span', {}, 'Пароль'), h('input', { class: 'input', name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
    error,
    h('button', { class: 'btn btn-dark', type: 'submit', style: 'width:100%;min-height:52px' }, 'Войти', icon('arrow')));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    error.hidden = true;
    try {
      await api('/login', { method: 'POST', body: { login: form.elements.login.value, password: form.elements.password.value } });
      await loadContext();
      await refreshCounts();
      render();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      button.disabled = false;
    }
  });
  app.replaceChildren(h('div', { class: 'login' },
    h('section', { class: 'login-art' },
      h('a', { class: 'brand', href: '/' }, icon('spartan'), h('span', { class: 'brand-text' }, h('b', {}, 'SPARTAN'), ' ', h('span', {}, 'SWIM'))),
      h('h1', {}, 'Каждое занятие ', h('em', {}, 'на счету.')),
      h('p', {}, 'Участники, абонементы, оплаты и посещаемость клуба. Отметить группу — пара нажатий с телефона.')),
    h('section', { class: 'login-form' }, form)));
  form.elements.login.focus();
}

async function logout() {
  await api('/logout', { method: 'POST' }).catch(() => {});
  ctx.user = null;
  renderLogin();
}

async function changePassword() {
  const { openModal, closeModal, bindSubmit, field, input } = await import('./ui.js');
  const form = h('form', { class: 'form' },
    field('Текущий пароль', input('current', '', { type: 'password', required: true, autocomplete: 'current-password' })),
    field('Новый пароль', input('next', '', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' }), { hint: 'Минимум 8 символов' }),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить')));
  bindSubmit(form, async data => {
    await api('/me/password', { method: 'POST', body: data });
    closeModal();
    toast('Пароль изменён', 'ok');
  });
  openModal('Смена пароля', form, { size: 'small' });
}

window.addEventListener('crm:logout', () => { if (ctx.user) { ctx.user = null; renderLogin('Сессия завершена. Войдите снова.'); } });
window.addEventListener('hashchange', render);
window.addEventListener('offline', () => toast('Нет интернета: изменения не сохранятся, пока связь не вернётся.', 'bad'));
window.addEventListener('online', () => toast('Связь восстановлена', 'ok'));

export async function refreshCounts() {
  if (!ctx.permissions.manageParticipants) return;
  try {
    const { stats } = await api('/dashboard');
    ctx.counts = stats;
  } catch { /* счётчики в меню не критичны */ }
}

/* ---------- «+» и «−» с защитой от ошибок ---------- */

/**
 * «+»: списывает одно занятие. Сервер сам проверяет остаток, дубли и заморозку;
 * если нужно подтверждение (остаток 0, повтор, срок истёк) — спрашиваем и повторяем запрос.
 */
export async function attend(participant, { date, groupId } = {}) {
  const body = { date, group_id: groupId };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await api(`/participants/${participant.id}/attend`, { method: 'POST', body });
      toast(`${participant.full_name}: посещение отмечено`, 'ok');
      return result.participant;
    } catch (error) {
      if (error.status === 409 && error.info.canConfirm) {
        const extra = error.info.confirmKind === 'extra';
        const ok = await ask(extra ? 'Повторная отметка' : 'Нужно подтверждение', error.message, { confirmLabel: extra ? 'Списать ещё раз' : 'Отметить' });
        if (!ok) return null;
        body.confirm = true;
        if (extra) body.extra = true;
        continue;
      }
      showError(error);
      return null;
    }
  }
  return null;
}

/** «−»: отменяет отметку (за дату или последнюю), причина сохраняется в журнале. */
export async function unattend(participant, { date, groupId } = {}) {
  const reason = await ask('Отменить посещение', `${participant.full_name}: ${date ? 'отметка за выбранную тренировку будет отменена' : 'последнее посещение будет отменено'}. Запись об отмене останется в журнале.`, {
    confirmLabel: 'Отменить посещение', danger: true, input: { label: 'Причина отмены', placeholder: 'Например: отметили по ошибке' },
  });
  if (reason === null) return null;
  try {
    const result = await api(`/participants/${participant.id}/unattend`, { method: 'POST', body: { date, group_id: groupId, reason } });
    toast('Посещение отменено');
    return result.participant;
  } catch (error) {
    showError(error);
    return null;
  }
}

/* ---------- Старт ---------- */

(async () => {
  try {
    await loadContext();
    await refreshCounts();
    render();
  } catch {
    renderLogin();
  }
})();
