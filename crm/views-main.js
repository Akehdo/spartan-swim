import { ctx, go, setQuery, attend, unattend, loadContext, refreshCounts } from './app.js';
import {
  h, setChildren, icon, api, ask, toast, showError, openModal, closeModal, bindSubmit, field, input, select, debounce,
  fmtDate, fmtDateTime, fmtMoney, groupDays, groupTime, groupLabel, badge, paymentBadge, statusBadge, leftTone,
  balanceWarnings, phoneLinks, plural, addDays, PAYMENT, STATUS, METHOD, DAY, DAYS,
} from './ui.js';

const coachOptions = (empty = 'Все тренеры') => [['', empty], ...ctx.coaches.map(c => [c.id, c.name])];
const coachShort = id => { const c = ctx.coaches.find(item => item.id === id); if (!c) return 'без тренера'; const parts = c.name.split(/s+/); return parts.length === 3 ? parts[1] : parts[0]; };
const groupOptions = (empty = 'Все группы', { activeOnly = false } = {}) => [['', empty], ...ctx.groups.filter(g => !activeOnly || g.active).map(g => [g.id, `${coachShort(g.coach_id)} · ${g.audience === 'children' ? 'Дети' : 'Взр.'} · ${groupDays(g)} · ${g.start_time}${g.level === 'master' ? ' · Мастер' : g.level === 'individual' ? ' · Индив.' : ''}${g.active ? '' : ' · закрыта'}`])];
const directionOptions = (empty = 'Все направления') => [['', empty], ...ctx.directions.filter(d => d.active).map(d => [d.id, d.name])];

function pageHead(eyebrow, title, ...actions) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('div', { class: 'eyebrow' }, eyebrow), h('h1', {}, title)),
    actions.length ? h('div', { class: 'page-actions' }, actions) : null);
}

/* ======================= Главная ======================= */

export async function viewDashboard() {
  const { stats, recent, todayGroups } = await api('/dashboard');
  ctx.counts = stats;
  const tile = (num, label, href, tone = '') => h(href ? 'a' : 'div', { class: `stat ${tone}`, href: href ? `#${href}` : null }, h('div', { class: 'num' }, num), h('div', { class: 'label' }, label));
  const p = ctx.permissions;
  return h('div', {},
    pageHead(new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date()), `Здравствуйте, ${ctx.user.name.split(' ')[0]}`,
      h('a', { class: 'btn btn-dark', href: '#/attendance' }, icon('check'), 'Отметить тренировку'),
      p.manageParticipants && h('button', { class: 'btn btn-bronze', onclick: () => participantForm() }, icon('plus'), 'Новый участник')),
    h('div', { class: 'stats' },
      tile(stats.active, 'Активных участников', '/participants?status=active', 'dark'),
      tile(stats.groups, 'Активных групп', '/groups'),
      tile(stats.visits_today, 'Посещений сегодня', '/reports?kind=visits&from=' + ctx.today + '&to=' + ctx.today),
      tile(stats.awaiting_payment, 'Ожидают оплаты', '/participants?payment=pending', stats.awaiting_payment ? 'attention' : ''),
      tile(stats.debt, 'Задолженность', '/participants?payment=debt', stats.debt ? 'alert' : ''),
      tile(stats.zero_left, 'Остаток 0 занятий', '/participants?balance=0', stats.zero_left ? 'alert' : ''),
      tile(stats.low_left, 'Осталось 1–2 занятия', '/participants?balance=low', stats.low_left ? 'attention' : ''),
      tile(stats.expiring, 'Срок истекает ≤ 7 дней', '/participants?expiring=1', stats.expiring ? 'attention' : ''),
      stats.new_leads !== undefined && tile(stats.new_leads + stats.new_event_registrations, 'Новые заявки с сайта', '/leads', stats.new_leads ? 'attention' : ''),
      stats.month_payments !== undefined && tile(fmtMoney(stats.month_payments), 'Оплаты за месяц', '/payments')),
    h('div', { class: 'grid-3' },
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, 'Тренировки сегодня'), h('a', { class: 'btn btn-ghost btn-sm', href: '#/groups' }, 'Все группы')),
        todayGroups.length ? h('ul', { class: 'list' }, todayGroups.map(g => h('li', {},
          h('span', { class: 'left', style: 'min-width:64px' }, g.start_time),
          h('div', { class: 'grow' }, h('div', { class: 'title' }, g.name || g.id), h('div', { class: 'muted small' }, `${g.coach_name || 'Тренер не назначен'} · ${g.members} ${plural(g.members, 'участник', 'участника', 'участников')}`)),
          h('a', { class: 'btn btn-dark btn-sm', href: `#/groups/${g.id}?date=${ctx.today}` }, 'Отметить')))) : h('p', { class: 'empty' }, 'Сегодня тренировок по расписанию нет.')),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, 'Последние изменения')),
        recent.length ? h('ul', { class: 'list' }, recent.map(entry => h('li', {},
          h('div', { class: 'grow' },
            h('div', { class: 'small' }, h('b', {}, entry.user_name || 'Сайт'), ' · ', describeAction(entry)),
            entry.participant_id ? h('a', { class: 'small', href: `#/participants/${entry.participant_id}` }, entry.full_name) : null),
          h('span', { class: 'muted small nowrap' }, fmtDateTime(entry.created_at))))) : h('p', { class: 'empty' }, 'Изменений пока нет.'))));
}

export function describeAction(entry) {
  const d = entry.details || {};
  switch (entry.action) {
    case 'attendance.add': return `отметил посещение ${fmtDate(d.date)}${d.over_limit ? ' (сверх абонемента)' : ''}${d.extra ? ' (повторно)' : ''}`;
    case 'attendance.cancel': return `отменил посещение ${fmtDate(d.date)}${d.reason ? ` — «${d.reason}»` : ''}`;
    case 'payment.create': return `оплата ${fmtMoney(d.amount)} (${METHOD[d.method] || d.method})`;
    case 'subscription.create': return `абонемент на ${d.lessons_total} ${plural(d.lessons_total, 'занятие', 'занятия', 'занятий')}`;
    case 'subscription.freeze': return `заморозка ${fmtDate(d.starts_on)}–${fmtDate(d.ends_on)}: ${d.reason}`;
    case 'balance.adjust': return `корректировка «${d.kind === 'lessons' ? 'всего' : 'пройдено'}» ${d.delta > 0 ? '+' : ''}${d.delta}: ${d.reason}`;
    case 'participant.create': return 'добавил участника';
    case 'participant.update': return `изменил: ${Object.keys(d).map(key => FIELD_NAMES[key] || key).join(', ')}`;
    case 'participant.delete': return `удалил участника ${d.full_name}`;
    case 'lead.update': return `заявка → ${d.status}`;
    case 'user.login': return `вошёл в CRM${d.ip ? ` (IP ${d.ip})` : ''}`;
    case 'user.login_blocked': return `вход заблокирован на 15 минут: ${d.reason === 'ip' ? `IP ${d.ip}` : `логин «${d.login}»`}`;
    default: return entry.action;
  }
}

const FIELD_NAMES = { full_name: 'ФИО', birth_date: 'дата рождения', phone: 'телефон', parent_name: 'родитель', direction_id: 'направление', coach_id: 'тренер', group_id: 'группа', payment_status: 'статус оплаты', status: 'статус', comment: 'комментарий' };

/* ======================= Участники ======================= */

export async function viewParticipants({ query }) {
  const filters = { q: '', coach: '', group: '', direction: '', status: '', payment: '', balance: '', expiring: '', ...query };
  const results = h('div', {});
  const count = h('span', { class: 'muted small' });
  const load = async () => {
    setQuery(filters);
    setChildren(results, h('p', { class: 'empty' }, 'Загрузка…'));
    try {
      const { participants } = await api('/participants', { query: filters });
      count.textContent = `${participants.length} ${plural(participants.length, 'участник', 'участника', 'участников')}`;
      setChildren(results, participantsTable(participants, { onChange: load }));
    } catch (error) { setChildren(results, h('p', { class: 'empty' }, error.message)); }
  };
  const bind = (name, el) => { el.addEventListener('change', () => { filters[name] = el.value; load(); }); return el; };
  const search = input('q', filters.q, { type: 'search', placeholder: 'Поиск по ФИО или телефону', 'aria-label': 'Поиск', autocomplete: 'off' });
  search.addEventListener('input', debounce(() => { filters.q = search.value; load(); }, 300));
  const balanceChip = (value, label) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(filters.balance === value), onclick: event => {
    filters.balance = filters.balance === value ? '' : value;
    event.currentTarget.parentElement.querySelectorAll('.chip').forEach(chip => chip.setAttribute('aria-pressed', 'false'));
    if (filters.balance) event.currentTarget.setAttribute('aria-pressed', 'true');
    load();
  } }, label);
  const view = h('div', {},
    pageHead('База клуба', 'Участники', ctx.permissions.manageParticipants && h('button', { class: 'btn btn-dark', onclick: () => participantForm() }, icon('plus'), 'Добавить участника'),
      h('button', { class: 'btn btn-line', onclick: () => import('./ui.js').then(m => m.download('/export/participants', filters)) }, icon('download'), 'Excel')),
    h('div', { class: 'toolbar' }, h('label', { class: 'search' }, icon('search'), search)),
    h('div', { class: 'toolbar' },
      ctx.permissions.seeAll && bind('coach', select('coach', coachOptions(), filters.coach, { 'aria-label': 'Тренер' })),
      bind('group', select('group', groupOptions(), filters.group, { 'aria-label': 'Группа' })),
      bind('direction', select('direction', directionOptions(), filters.direction, { 'aria-label': 'Направление' })),
      bind('status', select('status', [['', 'Активные и на паузе'], ...Object.entries(STATUS), ['all', 'Все, включая ушедших']], filters.status, { 'aria-label': 'Статус участника' })),
      bind('payment', select('payment', [['', 'Любая оплата'], ...Object.entries(PAYMENT)], filters.payment, { 'aria-label': 'Статус оплаты' }))),
    h('div', { class: 'toolbar' },
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Остаток занятий' }, balanceChip('0', 'Остаток 0'), balanceChip('low', '1–2 занятия'), balanceChip('ok', '3 и более'), balanceChip('none', 'Без абонемента')),
      filters.expiring && h('button', { class: 'chip', 'aria-pressed': 'true', onclick: () => { filters.expiring = ''; go('/participants', filters); } }, 'Срок истекает ✕'),
      count),
    results);
  load();
  return view;
}

/** Таблица (десктоп) и карточки (телефон) с «−/+» прямо в списке. */
export function participantsTable(list, { date, groupId, onChange } = {}) {
  if (!list.length) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, 'Никого не найдено. Измените фильтры или добавьте участника.'));
  const rowsById = new Map();
  const counter = p => attendanceCounter(p, { date, groupId, onUpdate: updated => { Object.assign(p, updated); rowsById.get(p.id)?.forEach(fn => fn()); } });
  const desktop = h('div', { class: 'panel table-wrap desktop-table' }, h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['Участник', 'Группа', 'Тренер', 'Абонемент', 'Осталось', 'Оплата', 'Статус', 'Посещения'].map(t => h('th', {}, t)))),
    h('tbody', {}, list.map(p => {
      const tr = h('tr', { class: p.status === 'left' ? 'muted-row' : '' });
      const fill = () => setChildren(tr,         h('td', {}, h('a', { class: 'person', href: `#/participants/${p.id}` }, p.full_name), h('div', { class: 'muted small' }, [p.age != null ? `${p.age} ${plural(p.age, 'год', 'года', 'лет')}` : null, p.phone].filter(Boolean).join(' · '))),
        h('td', { class: 'small' }, p.group_id ? h('span', {}, groupDays(p), h('br'), h('span', { class: 'muted' }, groupTime(p))) : '—'),
        h('td', { class: 'small' }, p.coach_name || '—'),
        h('td', { class: 'small nowrap' }, p.has_subscription ? `${p.lessons_total} ${plural(p.lessons_total, 'занятие', 'занятия', 'занятий')}` : h('span', { class: 'muted' }, 'нет')),
        h('td', {}, p.has_subscription ? h('span', { class: `left ${leftTone(p)}` }, p.lessons_left) : '—'),
        h('td', {}, paymentBadge(p.payment_status)),
        h('td', {}, statusBadge(p.status)),
        h('td', {}, p.status === 'left' ? '' : counter(p)));
      fill();
      (rowsById.get(p.id) || rowsById.set(p.id, []).get(p.id)).push(fill);
      return tr;
    }))));
  const mobile = h('div', { class: 'p-cards' }, list.map(p => {
    const card = h('article', { class: 'p-card' });
    const fill = () => setChildren(card,       h('div', {}, h('a', { class: 'name', href: `#/participants/${p.id}` }, p.full_name), h('div', { class: 'muted small' }, p.group_id ? `${groupDays(p)} · ${groupTime(p)}` : 'Без группы')),
      p.status === 'left' ? statusBadge(p.status) : counter(p),
      h('div', { class: 'sub' }, p.has_subscription ? badge(`Осталось ${p.lessons_left} из ${p.lessons_total}`, leftTone(p)) : badge('Без абонемента'), paymentBadge(p.payment_status), p.status !== 'active' ? statusBadge(p.status) : null));
    fill();
    (rowsById.get(p.id) || rowsById.set(p.id, []).get(p.id)).push(fill);
    return card;
  }));
  return h('div', {}, desktop, mobile);
}

/** [ − ] пройдено [ + ] */
export function attendanceCounter(p, { date, groupId, onUpdate } = {}) {
  const wrap = h('div', { class: 'counter' });
  const run = async action => {
    wrap.classList.add('busy');
    const updated = await action(p, { date, groupId });
    wrap.classList.remove('busy');
    if (updated) onUpdate?.(updated);
  };
  wrap.append(
    h('button', { class: 'minus', type: 'button', 'aria-label': `Отменить посещение: ${p.full_name}`, disabled: !p.lessons_used && p.has_subscription, onclick: () => run(unattend) }, icon('minus')),
    h('span', { class: 'value', 'aria-label': `Пройдено ${p.lessons_used ?? 0}` }, p.has_subscription ? p.lessons_used : '—', h('small', {}, p.has_subscription ? `из ${p.lessons_total}` : 'нет абон.')),
    h('button', { class: 'plus', type: 'button', 'aria-label': `Отметить посещение: ${p.full_name}`, onclick: () => run(attend) }, icon('plus')));
  return wrap;
}

/* ---------- Карточка участника ---------- */

export async function viewParticipant({ id }) {
  const data = await api(`/participants/${id}`);
  const { participant: p, subscriptions, attendance, payments, history } = data;
  const perms = ctx.permissions;
  const reload = () => go(`/participants/${p.id}`);
  const current = subscriptions[0];
  const warnings = balanceWarnings(p, ctx.today);
  const balance = h('section', { class: 'balance' },
    h('div', { class: 'eyebrow' }, current ? `Абонемент с ${fmtDate(current.starts_on)}${current.ends_on ? ` по ${fmtDate(current.ends_on)}` : ''}` : 'Абонемента нет'),
    h('div', { class: 'balance-nums' },
      h('div', {}, h('b', {}, p.has_subscription ? p.lessons_total : '—'), h('span', {}, 'Всего')),
      h('div', {}, h('b', {}, p.has_subscription ? p.lessons_used : '—'), h('span', {}, 'Пройдено')),
      h('div', { class: `accent ${p.lessons_left <= 0 && p.has_subscription ? 'bad' : ''}` }, h('b', {}, p.has_subscription ? p.lessons_left : '—'), h('span', {}, 'Осталось'))),
    p.status !== 'left' ? attendanceCounter(p, { onUpdate: reload }) : null,
    h('p', { class: 'balance-note' }, '«+» — отметить посещение сегодня, «−» — отменить последнее'),
    h('div', { class: 'page-actions', style: 'justify-content:center;margin-top:16px' },
      h('button', { class: 'btn btn-line btn-sm', onclick: () => markForDate(p, reload) }, icon('clock'), 'Другая дата'),
      perms.manageParticipants && h('button', { class: 'btn btn-bronze btn-sm', onclick: () => subscriptionForm(p, reload) }, icon('plus'), current ? 'Продлить абонемент' : 'Оформить абонемент'),
      perms.overrideLimits && current && h('button', { class: 'btn btn-line btn-sm', onclick: () => adjustForm(p, reload) }, 'Корректировка')));

  const facts = h('dl', { class: 'facts' },
    fact('Дата рождения', p.birth_date ? `${fmtDate(p.birth_date)}${p.age != null ? ` · ${p.age} ${plural(p.age, 'год', 'года', 'лет')}` : ''}` : '—'),
    fact('Телефон', p.phone || '—'),
    p.parent_name && fact('Родитель / контакт', p.parent_name),
    fact('Направление', p.direction_name || '—'),
    fact('Тренер', p.coach_name || '—'),
    fact('Группа', p.group_id ? h('a', { href: `#/groups/${p.group_id}` }, `${p.group_name || p.group_id} · ${groupDays(p)} · ${groupTime(p)}`) : '—'),
    fact('Статус оплаты', paymentBadge(p.payment_status)),
    fact('Статус участника', statusBadge(p.status)),
    perms.finance && fact('Последняя оплата', p.last_paid_on ? `${fmtMoney(p.last_paid_amount)} · ${fmtDate(p.last_paid_on)}` : '—'),
    fact('В клубе с', fmtDate(p.created_at)));

  const tabsContent = h('div', {});
  const tabs = [
    ['Посещения', () => attendanceHistory(attendance, p, reload)],
    ['Абонементы', () => subscriptionsList(subscriptions, p, reload)],
    perms.finance && ['Оплаты', () => paymentsList(payments, p, reload)],
    ['История изменений', () => historyList(history)],
  ].filter(Boolean);
  const tabButtons = tabs.map(([label, render], index) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(index === 0), onclick: event => {
    tabButtons.forEach(b => b.setAttribute('aria-selected', 'false'));
    event.currentTarget.setAttribute('aria-selected', 'true');
    setChildren(tabsContent, render());
  } }, label));
  tabsContent.append(tabs[0][1]());

  return h('div', {},
    h('a', { class: 'back-link', href: '#/participants' }, icon('back'), 'Все участники'),
    pageHead(p.group_id ? `${p.audience === 'children' ? 'Дети' : 'Взрослые'} · ${groupDays(p)} ${groupTime(p)}` : 'Участник', p.full_name,
      phoneLinks(p.phone),
      perms.manageParticipants && h('button', { class: 'btn btn-dark', onclick: () => participantForm(p, reload) }, 'Редактировать'),
      !perms.manageParticipants && h('button', { class: 'btn btn-line', onclick: () => commentForm(p, reload) }, 'Комментарий')),
    warnings.length ? h('div', { class: 'stack', style: 'gap:8px;margin-bottom:18px' }, warnings.map(([tone, text]) => h('div', { class: `alert ${tone}` }, icon('alert'), text))) : null,
    h('div', { class: 'profile' },
      h('div', { class: 'stack' },
        h('section', { class: 'panel panel-pad' }, facts, p.comment ? h('div', { style: 'margin-top:18px' }, h('div', { class: 'eyebrow' }, 'Комментарий'), h('p', { style: 'margin-top:6px;white-space:pre-wrap' }, p.comment)) : null),
        h('section', { class: 'panel' }, h('div', { class: 'tabs', role: 'tablist' }, tabButtons), tabsContent),
        perms.manageParticipants && h('div', { class: 'page-actions' },
          p.status !== 'left' ? h('button', { class: 'btn btn-line', onclick: () => setStatus(p, 'left', reload) }, 'Перевести в архив («Ушёл»)') : h('button', { class: 'btn btn-line', onclick: () => setStatus(p, 'active', reload) }, 'Вернуть из архива'),
          perms.finance && h('button', { class: 'btn btn-line', onclick: () => paymentForm(p, reload) }, icon('card'), 'Добавить оплату'),
          current && h('button', { class: 'btn btn-line', onclick: () => freezeForm(p, current, reload) }, 'Заморозить абонемент'),
          perms.manageSystem && h('button', { class: 'btn btn-ghost', style: 'color:var(--bad)', onclick: () => deleteParticipant(p) }, 'Удалить данные'))),
      balance));
}

const fact = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));

function attendanceHistory(rows, p, reload) {
  if (!rows.length) return h('p', { class: 'empty' }, 'Посещений пока нет.');
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['Дата', 'Группа', 'Отметил', 'Статус', ''].map(t => h('th', {}, t)))),
    h('tbody', {}, rows.map(a => h('tr', { class: a.cancelled_at ? 'cancelled' : '' },
      h('td', { class: 'nowrap' }, fmtDate(a.session_date)),
      h('td', { class: 'small' }, a.group_name || a.group_id || '—'),
      h('td', { class: 'small' }, a.created_by_name || '—', h('div', { class: 'muted' }, fmtDateTime(a.created_at))),
      h('td', { class: 'small reason' }, a.cancelled_at ? h('span', {}, badge('Отменено'), ' ', a.cancelled_by_name, a.cancel_reason ? ` — «${a.cancel_reason}»` : '') : [badge('Посещение', 'ok'), a.over_limit ? [' ', badge('сверх абонемента', 'bad')] : null, a.extra ? [' ', badge('повторно', 'warn')] : null]),
      h('td', {}, a.cancelled_at ? '' : h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => {
        const reason = await ask('Отменить отметку', `Отметка за ${fmtDate(a.session_date)} будет отменена. Запись останется в журнале.`, { danger: true, confirmLabel: 'Отменить', input: { label: 'Причина' } });
        if (reason === null) return;
        try { await api(`/attendance/${a.id}/cancel`, { method: 'POST', body: { reason } }); toast('Отметка отменена'); reload(); } catch (e) { showError(e); }
      } }, 'Отменить')))))));
}

function subscriptionsList(subs, p, reload) {
  if (!subs.length) return h('p', { class: 'empty' }, 'Абонементов пока нет.');
  return h('ul', { class: 'list' }, subs.map((s, index) => h('li', {},
    h('div', { class: 'grow' },
      h('div', { class: 'title' }, `${s.lessons_total + s.lessons_adjust} ${plural(s.lessons_total, 'занятие', 'занятия', 'занятий')}`, index === 0 ? [' ', badge('текущий', 'bronze')] : null),
      h('div', { class: 'muted small' }, `${fmtDate(s.starts_on)} — ${s.ends_on ? fmtDate(s.ends_on) : 'без срока'} · пройдено ${s.attended + s.used_adjust}${s.price !== undefined ? ` · ${fmtMoney(s.price)}` : ''}`),
      s.freezes.length ? h('div', { class: 'small', style: 'margin-top:4px' }, s.freezes.map(f => badge(`Заморозка ${fmtDate(f.starts_on)}–${fmtDate(f.ends_on)}: ${f.reason}`, 'info'))) : null,
      s.comment ? h('div', { class: 'small' }, s.comment) : null))));
}

function paymentsList(rows, p, reload) {
  const add = ctx.permissions.manageParticipants && h('div', { style: 'padding:14px 22px' }, h('button', { class: 'btn btn-dark btn-sm', onclick: () => paymentForm(p, reload) }, icon('plus'), 'Добавить оплату'));
  if (!rows?.length) return h('div', {}, h('p', { class: 'empty' }, 'Оплат пока нет.'), add);
  return h('div', {}, h('ul', { class: 'list' }, rows.map(pay => h('li', {},
    h('div', { class: 'grow' }, h('div', { class: 'title' }, fmtMoney(pay.amount)), h('div', { class: 'muted small' }, `${METHOD[pay.method]} · внёс ${pay.created_by_name || '—'}${pay.comment ? ` · ${pay.comment}` : ''}`)),
    h('span', { class: 'nowrap' }, fmtDate(pay.paid_on))))), add);
}

function historyList(rows) {
  if (!rows.length) return h('p', { class: 'empty' }, 'Изменений пока нет.');
  return h('ul', { class: 'list' }, rows.map(entry => h('li', {},
    h('div', { class: 'grow small' }, h('b', {}, entry.user_name || 'Система'), ' — ', describeAction(entry)),
    h('span', { class: 'muted small nowrap' }, fmtDateTime(entry.created_at)))));
}

async function markForDate(p, reload) {
  const form = h('form', { class: 'form' },
    field('Дата тренировки', input('date', ctx.today, { type: 'date', max: ctx.today, required: true })),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Отметить посещение')));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const date = form.elements.date.value;
    closeModal();
    if (await attend(p, { date })) reload();
  });
  openModal('Отметить за дату', form, { size: 'small' });
}

async function setStatus(p, status, reload) {
  const ok = await ask(status === 'left' ? 'В архив' : 'Вернуть участника', status === 'left' ? `${p.full_name} будет переведён в статус «Ушёл». История оплат и посещений сохранится.` : `Вернуть ${p.full_name} в активные?`);
  if (!ok) return;
  try { await api(`/participants/${p.id}`, { method: 'PATCH', body: { status } }); toast('Статус обновлён', 'ok'); reload(); } catch (e) { showError(e); }
}

async function deleteParticipant(p) {
  const word = await ask('Удалить данные участника', 'Удаление безвозвратно стирает карточку, абонементы, оплаты и посещения. Используйте только по запросу на удаление персональных данных. Для ухода из клуба переведите участника в архив.', { danger: true, confirmLabel: 'Удалить навсегда', input: { label: 'Введите слово УДАЛИТЬ', required: true } });
  if (word === null) return;
  try { await api(`/participants/${p.id}`, { method: 'DELETE', body: { confirm: word } }); toast('Данные удалены'); go('/participants'); } catch (e) { showError(e); }
}

/* ---------- Формы участника ---------- */

export function participantForm(p = null, onSaved, { prefill = {}, leadId = null } = {}) {
  const v = { payment_status: 'pending', status: 'active', ...prefill, ...(p || {}) };
  const isNew = !p;
  const groupSel = select('group_id', groupOptions('Без группы', { activeOnly: isNew }), v.group_id);
  const coachSel = select('coach_id', coachOptions('Как у группы'), v.coach_id);
  const directionSel = select('direction_id', directionOptions('Не выбрано'), v.direction_id);
  groupSel.addEventListener('change', () => {
    const g = ctx.groups.find(item => item.id === groupSel.value);
    if (g?.coach_id) coachSel.value = g.coach_id;
    if (g?.direction_id) directionSel.value = g.direction_id;
  });
  const form = h('form', { class: 'form' },
    field('ФИО участника', input('full_name', v.full_name, { required: true, minlength: 2, maxlength: 150, autocomplete: 'off' }), { required: true }),
    h('div', { class: 'form-row' },
      field('Дата рождения', input('birth_date', v.birth_date, { type: 'date', max: ctx.today })),
      field('Телефон', input('phone', v.phone, { type: 'tel', placeholder: '+7 707 000 00 00', inputmode: 'tel' }), { hint: 'Участника или родителя' })),
    field('Родитель / контактное лицо', input('parent_name', v.parent_name, { maxlength: 150 })),
    h('div', { class: 'form-row three' }, field('Группа', groupSel), field('Тренер', coachSel, { required: true, hint: 'Клиент закрепляется за тренером группы' }), field('Направление', directionSel)),
    h('div', { class: 'form-row' },
      field('Статус оплаты', select('payment_status', Object.entries(PAYMENT), v.payment_status)),
      field('Статус участника', select('status', Object.entries(STATUS), v.status))),
    field('Комментарий', h('textarea', { class: 'input', name: 'comment', maxlength: 3000, placeholder: 'Ограничения по расписанию, пожелания, заметки' }, v.comment || '')),
    isNew && h('fieldset', {}, h('legend', {}, 'Первый абонемент'),
      h('div', { class: 'form-row three' },
        field('Всего занятий', input('lessons_total', v.lessons_total ?? '', { type: 'number', min: 1, max: 500, placeholder: '8 или 12' }), { hint: 'Пусто — без абонемента' }),
        ctx.permissions.finance && field('Цена, ₸', input('price', '', { type: 'number', min: 0, step: 100 })),
        field('Действует до', input('ends_on', '', { type: 'date' }))),
      ctx.permissions.finance && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'paid' }), 'Оплата получена сегодня'),
      ctx.permissions.finance && field('Способ оплаты', select('method', Object.entries(METHOD), 'cash'))),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, isNew ? 'Создать карточку' : 'Сохранить')));
  bindSubmit(form, async data => {
    const body = { full_name: data.full_name, birth_date: data.birth_date || null, phone: data.phone, parent_name: data.parent_name, group_id: data.group_id || null, coach_id: data.coach_id || null, direction_id: data.direction_id || null, payment_status: data.payment_status, status: data.status, comment: data.comment };
    if (isNew && data.lessons_total) body.subscription = { lessons_total: Number(data.lessons_total), price: data.price || 0, ends_on: data.ends_on || null, paid: data.paid, method: data.method };
    const result = isNew
      ? await api(leadId ? `/leads/${leadId}/convert` : '/participants', { method: 'POST', body })
      : await api(`/participants/${p.id}`, { method: 'PATCH', body });
    closeModal();
    toast(isNew ? 'Участник добавлен' : 'Сохранено', 'ok');
    refreshCounts();
    if (onSaved) onSaved(result.participant); else go(`/participants/${result.participant.id}`);
  });
  openModal(isNew ? 'Новый участник' : 'Редактирование', form);
}

function commentForm(p, reload) {
  const form = h('form', { class: 'form' },
    field('Комментарий', h('textarea', { class: 'input', name: 'comment', maxlength: 3000 }, p.comment || '')),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить')));
  bindSubmit(form, async data => { await api(`/participants/${p.id}`, { method: 'PATCH', body: { comment: data.comment } }); closeModal(); reload(); });
  openModal('Комментарий', form, { size: 'small' });
}

function subscriptionForm(p, reload) {
  const form = h('form', { class: 'form' },
    h('p', { class: 'muted small' }, 'Новый абонемент становится текущим. Предыдущий со всей историей посещений сохраняется.'),
    h('div', { class: 'form-row' },
      field('Всего занятий', input('lessons_total', p.lessons_total || 8, { type: 'number', min: 1, max: 500, required: true }), { required: true }),
      ctx.permissions.finance && field('Цена, ₸', input('price', p.price || '', { type: 'number', min: 0, step: 100 }))),
    h('div', { class: 'form-row' },
      field('Начало', input('starts_on', ctx.today, { type: 'date', required: true })),
      field('Окончание', input('ends_on', addDays(ctx.today, 30), { type: 'date' }), { hint: 'Можно оставить пустым' })),
    ctx.permissions.finance && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'paid', checked: true }), 'Оплата получена'),
    ctx.permissions.finance && field('Способ оплаты', select('method', Object.entries(METHOD), 'kaspi')),
    field('Комментарий', input('comment', '', { maxlength: 500 })),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Оформить')));
  bindSubmit(form, async data => {
    await api(`/participants/${p.id}/subscriptions`, { method: 'POST', body: { ...data, lessons_total: Number(data.lessons_total), ends_on: data.ends_on || null } });
    closeModal(); toast('Абонемент оформлен', 'ok'); reload();
  });
  openModal('Абонемент', form);
}

export function paymentForm(p, reload) {
  const form = h('form', { class: 'form' },
    h('div', { class: 'form-row' },
      field('Сумма, ₸', input('amount', p.price || '', { type: 'number', min: 1, step: 1, required: true }), { required: true }),
      field('Дата оплаты', input('paid_on', ctx.today, { type: 'date', required: true, max: ctx.today }))),
    field('Способ', select('method', Object.entries(METHOD), 'kaspi')),
    field('Комментарий', input('comment', '', { maxlength: 500, placeholder: 'За какой период / абонемент' })),
    p.subscription_id && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'link', checked: true }), 'Привязать к текущему абонементу'),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить оплату')));
  bindSubmit(form, async data => {
    await api('/payments', { method: 'POST', body: { participant_id: p.id, amount: Number(data.amount), paid_on: data.paid_on, method: data.method, comment: data.comment, subscription_id: data.link ? p.subscription_id : null } });
    closeModal(); toast('Оплата сохранена', 'ok'); reload?.();
  });
  openModal(`Оплата · ${p.full_name}`, form, { size: 'small' });
}

function freezeForm(p, sub, reload) {
  const form = h('form', { class: 'form' },
    h('p', { class: 'muted small' }, 'В период заморозки посещения не списываются. Если у абонемента есть срок, он продлится на число дней заморозки.'),
    h('div', { class: 'form-row' },
      field('С', input('starts_on', ctx.today, { type: 'date', required: true })),
      field('По', input('ends_on', addDays(ctx.today, 14), { type: 'date', required: true }))),
    field('Причина', input('reason', '', { required: true, minlength: 2, maxlength: 300, placeholder: 'Болезнь, отпуск…' }), { required: true }),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Заморозить')));
  bindSubmit(form, async data => { await api(`/subscriptions/${sub.id}/freeze`, { method: 'POST', body: data }); closeModal(); toast('Абонемент заморожен', 'ok'); reload(); });
  openModal('Заморозка абонемента', form, { size: 'small' });
}

function adjustForm(p, reload) {
  const form = h('form', { class: 'form' },
    h('p', { class: 'muted small' }, `Сейчас: всего ${p.lessons_total}, пройдено ${p.lessons_used}, осталось ${p.lessons_left}. Корректировка записывается в журнал.`),
    h('div', { class: 'form-row' },
      field('Что меняем', select('kind', [['lessons', 'Всего занятий (добавить/убрать)'], ['used', 'Пройдено (счётчик)']], 'lessons')),
      field('Изменение', input('delta', '1', { type: 'number', min: -500, max: 500, required: true }), { hint: 'Например 2 или −1' })),
    field('Причина', input('reason', '', { required: true, minlength: 2, maxlength: 300 }), { required: true }),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Применить')));
  bindSubmit(form, async data => { await api(`/participants/${p.id}/adjust`, { method: 'POST', body: { ...data, delta: Number(data.delta) } }); closeModal(); toast('Корректировка сохранена', 'ok'); reload(); });
  openModal('Ручная корректировка', form, { size: 'small' });
}

/* ======================= Группы ======================= */

export async function viewGroups() {
  const { groups } = await api('/groups');
  // Расписание по тренерам; закрытые группы — отдельно внизу.
  const active = groups.filter(g => g.active);
  const sections = ctx.coaches.map(c => ({ title: c.name, sub: c.role, list: active.filter(g => g.coach_id === c.id) }))
    .concat([{ title: 'Без тренера', sub: 'Назначьте тренера: записавшиеся закрепляются за ним', list: active.filter(g => !g.coach_id) }])
    .filter(section => section.list.length);
  const closed = groups.filter(g => !g.active);
  const sectionTitle = (title, sub) => h('div', { style: 'margin-bottom:12px' }, h('h2', { style: 'font-size:22px;text-transform:uppercase' }, title), sub ? h('p', { class: 'muted small' }, sub) : null);
  const card = g => h('a', { class: 'group-card', href: `#/groups/${g.id}` },
    h('div', { style: 'display:flex;justify-content:space-between;gap:8px;align-items:flex-start' },
      h('div', {}, h('div', { class: 'time' }, groupTime(g)), h('div', { class: 'muted small', style: 'margin-top:4px' }, g.name)),
      h('div', { style: 'display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end' }, g.level === 'master' ? badge('Мастер', 'bronze') : null, g.level === 'individual' ? badge('Индивидуально', 'info') : null, !g.active ? badge('Закрыта') : null, !g.show_on_site ? badge('Скрыта на сайте') : null)),
    h('div', { class: 'days' }, g.days.map(day => h('span', { class: 'day-chip' }, DAY[day]))),
    h('div', { class: 'meta' }, h('span', {}, g.coach_name || 'Тренер не назначен'), h('span', {}, g.direction_name || '')),
    h('div', { class: 'meta' }, h('b', { style: 'color:var(--ink)' }, `${g.members}${g.capacity ? ` / ${g.capacity}` : ''} ${plural(g.members, 'участник', 'участника', 'участников')}`), g.paused ? h('span', {}, `на паузе ${g.paused}`) : null),
    g.capacity ? h('div', { class: 'bar' }, h('span', { style: `width:${Math.min(100, Math.round(g.members / g.capacity * 100))}%` })) : null,
    ctx.permissions.manageSystem && h('button', { class: 'btn btn-ghost btn-sm', style: 'align-self:flex-start', onclick: event => { event.preventDefault(); groupForm(g); } }, 'Изменить'));
  return h('div', {},
    pageHead('Расписание · совпадает с сайтом', 'Группы', ctx.permissions.manageSystem && h('button', { class: 'btn btn-dark', onclick: () => groupForm() }, icon('plus'), 'Новая группа')),
    !groups.length ? h('div', { class: 'panel' }, h('p', { class: 'empty' }, 'За вами пока не закреплены группы. Обратитесь к владельцу.')) : null,
    sections.map(section => h('section', { style: 'margin-bottom:28px' }, sectionTitle(section.title, section.sub),
      ['children', 'adults'].map(aud => section.list.some(g => g.audience === aud) ? h('div', { style: 'margin-bottom:14px' },
        h('div', { class: 'eyebrow', style: 'margin-bottom:8px' }, aud === 'children' ? 'Дети' : 'Взрослые'),
        h('div', { class: 'group-cards' }, section.list.filter(g => g.audience === aud).map(card))) : null))),
    closed.length ? h('details', { class: 'panel', style: 'margin-top:8px' }, h('summary', { class: 'panel-head', style: 'cursor:pointer' }, h('h2', {}, `Закрытые группы · ${closed.length}`)),
      h('div', { class: 'panel-pad' }, h('div', { class: 'group-cards' }, closed.map(card)))) : null);
}

function groupForm(g = null) {
  const v = { audience: 'children', level: 'all', active: true, show_on_site: true, days: ['mon', 'wed', 'fri'], start_time: '08:00', end_time: '09:00', ...(g || {}) };
  const form = h('form', { class: 'form' },
    !g && field('ID (латиница)', input('id', '', { required: true, pattern: '[a-zA-Z0-9_-]{1,80}', placeholder: 'children-mwf-1700' }), { hint: 'Не меняется после создания' }),
    field('Название', input('name', v.name, { maxlength: 120, placeholder: 'Дети 17:00' })),
    h('div', { class: 'form-row' },
      field('Аудитория', select('audience', [['children', 'Дети'], ['adults', 'Взрослые']], v.audience)),
      field('Уровень', select('level', [['all', 'Обычная — открыта запись'], ['individual', 'Индивидуально'], ['master', 'Мастер — без записи с сайта']], v.level))),
    h('div', { class: 'field' }, h('span', {}, 'Дни'), h('div', { class: 'days-pick' }, DAYS.map(day => h('label', {}, h('input', { type: 'checkbox', name: 'days', value: day, checked: v.days.includes(day), dataset: { multi: '1' } }), h('span', {}, DAY[day]))))),
    h('div', { class: 'form-row three' },
      field('Начало', input('start_time', v.start_time, { type: 'time', required: true })),
      field('Окончание', input('end_time', v.end_time, { type: 'time', required: true })),
      field('Лимит мест', input('capacity', v.capacity ?? '', { type: 'number', min: 1, max: 500 }))),
    h('div', { class: 'form-row' },
      field('Тренер', select('coach_id', ctx.coaches.filter(c => c.active || c.id === v.coach_id).map(c => [c.id, c.name]), v.coach_id || ctx.coaches[0]?.id, { required: true }), { required: true, hint: 'Записавшиеся с сайта закрепляются за ним' }),
      field('Направление', select('direction_id', directionOptions('Не выбрано'), v.direction_id))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: v.active }), 'Группа работает (на сайте открыта для записи)'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'show_on_site', checked: v.show_on_site }), 'Показывать в расписании на сайте'),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить')));
  bindSubmit(form, async data => {
    const body = { ...data, capacity: data.capacity ? Number(data.capacity) : null, direction_id: data.direction_id || null, coach_id: data.coach_id || null };
    if (g) await api(`/groups/${g.id}`, { method: 'PATCH', body }); else await api('/groups', { method: 'POST', body });
    closeModal(); toast('Группа сохранена. Расписание на сайте обновится.', 'ok');
    await loadContext(); go('/groups');
  });
  openModal(g ? 'Группа' : 'Новая группа', form);
}

/* ======================= Посещаемость ======================= */

export async function viewAttendance({ query }) {
  const date = query.date || ctx.today;
  const weekday = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${date}T12:00:00`).getDay()];
  const todays = ctx.groups.filter(g => g.active && g.days.includes(weekday));
  const others = ctx.groups.filter(g => g.active && !todays.includes(g));
  const dateInput = input('date', date, { type: 'date', max: ctx.today, 'aria-label': 'Дата тренировки' });
  dateInput.addEventListener('change', () => go('/attendance', { date: dateInput.value }));
  const item = g => h('li', {},
    h('span', { class: 'left', style: 'min-width:64px' }, g.start_time),
    h('div', { class: 'grow' }, h('div', { class: 'title' }, g.name || g.id), h('div', { class: 'muted small' }, `${groupDays(g)} · ${g.coach_name || 'без тренера'}`)),
    h('a', { class: 'btn btn-dark btn-sm', href: `#/groups/${g.id}?date=${date}` }, 'Открыть'));
  return h('div', {},
    pageHead('Выберите группу', 'Посещаемость'),
    h('div', { class: 'toolbar' }, h('label', { class: 'field', style: 'max-width:220px' }, h('span', {}, 'Дата тренировки'), dateInput),
      date !== ctx.today ? h('button', { class: 'btn btn-line', onclick: () => go('/attendance') }, 'Сегодня') : null),
    h('section', { class: 'panel', style: 'margin-bottom:20px' },
      h('div', { class: 'panel-head' }, h('h2', {}, `По расписанию · ${fmtDate(date)}`)),
      todays.length ? h('ul', { class: 'list' }, todays.map(item)) : h('p', { class: 'empty' }, 'В этот день по расписанию тренировок нет.')),
    others.length ? h('details', { class: 'panel' }, h('summary', { class: 'panel-head', style: 'cursor:pointer' }, h('h2', {}, 'Другие группы')), h('ul', { class: 'list' }, others.map(item))) : null);
}

/** Список группы: одна кнопка на человека — «Пришёл» / «Отмечен ✓». */
export async function viewRoster({ id, query }) {
  const data = await api(`/groups/${id}/roster`, { query: { date: query.date || ctx.today } });
  const { group, date } = data;
  const people = data.participants;
  const summary = h('div', { class: 'roster-summary' });
  const list = h('div', { class: 'panel' });
  const dateInput = input('date', date, { type: 'date', max: ctx.today, 'aria-label': 'Дата тренировки' });
  dateInput.addEventListener('change', () => go(`/groups/${id}`, { date: dateInput.value }));
  const scheduled = group.days.includes(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${date}T12:00:00`).getDay()]);

  const updateSummary = () => {
    const marked = people.filter(p => p.attended_id).length;
    setChildren(summary,       h('div', {}, h('div', { class: 'big' }, `${marked} / ${people.filter(p => p.status === 'active').length}`), h('div', { class: 'small' }, 'отмечено')),
      h('div', { class: 'small', style: 'color:#c7d3df' }, `${fmtDate(date)} · ${groupDays(group)} · ${groupTime(group)}`),
      !scheduled ? badge('В этот день нет тренировки по расписанию', 'warn') : null);
  };
  const row = p => {
    const el = h('div', { class: 'roster-row' });
    const fill = () => {
      el.className = `roster-row ${p.attended_id ? 'marked' : ''}`;
      const button = h('button', { class: `mark-btn ${p.attended_id ? 'done' : ''}`, type: 'button', 'aria-pressed': String(Boolean(p.attended_id)), onclick: async () => {
        button.disabled = true;
        const updated = p.attended_id ? await unattend(p, { date, groupId: group.id }) : await attend(p, { date, groupId: group.id });
        button.disabled = false;
        if (updated) { const wasMarked = Boolean(p.attended_id); Object.assign(p, updated, { attended_id: wasMarked ? null : true }); fill(); updateSummary(); }
      } }, icon(p.attended_id ? 'check' : 'plus'), p.attended_id ? 'Отмечен' : 'Пришёл');
      setChildren(el,         h('div', {}, h('a', { class: 'name', href: `#/participants/${p.id}` }, p.full_name),
          h('div', { class: 'meta' },
            p.has_subscription ? badge(`Осталось ${p.lessons_left} из ${p.lessons_total}`, leftTone(p)) : badge('Без абонемента', ['trial', 'free'].includes(p.payment_status) ? 'info' : 'bad'),
            p.payment_status !== 'paid' ? paymentBadge(p.payment_status) : null,
            p.status === 'paused' ? statusBadge('paused') : null,
            p.frozen_until ? badge(`заморозка до ${fmtDate(p.frozen_until)}`, 'info') : null)),
        h('div', { class: 'counter-cell muted small nowrap' }, p.has_subscription ? `пройдено ${p.lessons_used}` : ''),
        button);
    };
    fill();
    return el;
  };
  list.append(...(people.length ? people.map(row) : [h('p', { class: 'empty' }, 'В группе пока нет участников.')]));
  updateSummary();
  return h('div', {},
    h('a', { class: 'back-link', href: `#/attendance?date=${date}` }, icon('back'), 'Все группы'),
    pageHead(`${group.audience === 'children' ? 'Дети' : 'Взрослые'} · ${groupDays(group)}`, `${group.name || group.id}`,
      ctx.permissions.manageParticipants && h('button', { class: 'btn btn-line', onclick: () => participantForm(null, () => go(`/groups/${id}`, { date }), { prefill: { group_id: group.id, coach_id: group.coach_id, direction_id: group.direction_id } }) }, icon('plus'), 'Добавить в группу')),
    h('div', { class: 'roster-head' }, h('label', { class: 'field', style: 'max-width:220px' }, h('span', {}, 'Дата тренировки'), dateInput),
      date !== ctx.today ? h('button', { class: 'btn btn-line', style: 'align-self:flex-end', onclick: () => go(`/groups/${id}`) }, 'Сегодня') : null),
    summary, list,
    h('p', { class: 'muted small', style: 'margin-top:12px' }, 'Нажатие «Пришёл» списывает одно занятие. Повторное нажатие на «Отмечен» отменяет отметку — запись об отмене остаётся в журнале.'));
}
