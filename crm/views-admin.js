import { ctx, go, setQuery, loadContext, refreshCounts } from './app.js';
import { participantForm, paymentForm, describeAction } from './views-main.js';
import {
  h, setChildren, icon, api, ask, toast, showError, openModal, closeModal, bindSubmit, field, input, select, debounce, download,
  fmtDate, fmtDateTime, fmtMoney, groupDays, badge, paymentBadge, plural, addDays, PAYMENT, METHOD, ROLE,
} from './ui.js';

function pageHead(eyebrow, title, ...actions) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('div', { class: 'eyebrow' }, eyebrow), h('h1', {}, title)),
    actions.length ? h('div', { class: 'page-actions' }, actions) : null);
}

function periodInputs(filters, onChange) {
  const from = input('from', filters.from, { type: 'date', 'aria-label': 'С' });
  const to = input('to', filters.to, { type: 'date', 'aria-label': 'По' });
  from.addEventListener('change', () => { filters.from = from.value; onChange(); });
  to.addEventListener('change', () => { filters.to = to.value; onChange(); });
  const preset = (label, f, t) => h('button', { class: 'chip', type: 'button', onclick: () => { filters.from = from.value = f; filters.to = to.value = t; onChange(); } }, label);
  const monthStart = `${ctx.today.slice(0, 8)}01`;
  return [
    h('label', { class: 'field', style: 'flex:0 1 170px' }, h('span', {}, 'С'), from),
    h('label', { class: 'field', style: 'flex:0 1 170px' }, h('span', {}, 'По'), to),
    h('div', { class: 'chips', style: 'align-self:flex-end' }, preset('Сегодня', ctx.today, ctx.today), preset('7 дней', addDays(ctx.today, -6), ctx.today), preset('Этот месяц', monthStart, ctx.today), preset('30 дней', addDays(ctx.today, -29), ctx.today)),
  ];
}

/* ======================= Оплаты ======================= */

export async function viewPayments({ query }) {
  const filters = { from: `${ctx.today.slice(0, 8)}01`, to: ctx.today, method: '', payment: '', ...query };
  const body = h('div', {});
  const total = h('div', { class: 'stats' });
  const load = async () => {
    setQuery(filters);
    try {
      const { payments } = await api('/payments', { query: filters });
      const sum = payments.reduce((acc, p) => acc + Number(p.amount), 0);
      const byMethod = Object.entries(METHOD).map(([key, label]) => [label, payments.filter(p => p.method === key).reduce((a, p) => a + Number(p.amount), 0)]).filter(([, value]) => value);
      setChildren(total,         h('div', { class: 'stat dark' }, h('div', { class: 'num' }, fmtMoney(sum)), h('div', { class: 'label' }, `${payments.length} ${plural(payments.length, 'оплата', 'оплаты', 'оплат')} за период`)),
        ...byMethod.map(([label, value]) => h('div', { class: 'stat' }, h('div', { class: 'num', style: 'font-size:28px' }, fmtMoney(value)), h('div', { class: 'label' }, label))));
      setChildren(body, payments.length ? h('div', { class: 'panel table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, ['Дата', 'Участник', 'Сумма', 'Способ', 'Абонемент', 'Группа / тренер', 'Внёс'].map(t => h('th', {}, t)))),
        h('tbody', {}, payments.map(p => h('tr', {},
          h('td', { class: 'nowrap' }, fmtDate(p.paid_on)),
          h('td', {}, h('a', { class: 'person', href: `#/participants/${p.participant_id}` }, p.full_name), h('div', {}, paymentBadge(p.payment_status))),
          h('td', { class: 'num nowrap' }, h('b', {}, fmtMoney(p.amount))),
          h('td', {}, METHOD[p.method]),
          h('td', { class: 'small' }, p.subscription_lessons ? `${p.subscription_lessons} зан. с ${fmtDate(p.subscription_starts_on)}` : '—', p.comment ? h('div', { class: 'muted' }, p.comment) : null),
          h('td', { class: 'small' }, p.group_id ? `${groupDays(p)} ${p.start_time || ''}` : '—', h('div', { class: 'muted' }, p.coach_name || '')),
          h('td', { class: 'small muted' }, p.created_by_name || '—')))))) : h('div', { class: 'panel' }, h('p', { class: 'empty' }, 'За период оплат нет.')));
    } catch (error) { setChildren(body, h('p', { class: 'empty' }, error.message)); }
  };
  const bind = (name, el) => { el.addEventListener('change', () => { filters[name] = el.value; load(); }); return el; };
  const view = h('div', {},
    pageHead('Финансы', 'Оплаты',
      ctx.permissions.manageParticipants && h('button', { class: 'btn btn-dark', onclick: () => pickParticipant(p => paymentForm(p, load)) }, icon('plus'), 'Добавить оплату'),
      h('button', { class: 'btn btn-line', onclick: () => download('/export/payments', filters) }, icon('download'), 'Excel'),
      h('a', { class: 'btn btn-line', href: '#/participants?payment=debt' }, 'Задолженности')),
    h('div', { class: 'toolbar' }, periodInputs(filters, load),
      h('label', { class: 'field', style: 'flex:0 1 170px' }, h('span', {}, 'Способ'), bind('method', select('method', [['', 'Любой'], ...Object.entries(METHOD)], filters.method))),
      h('label', { class: 'field', style: 'flex:0 1 200px' }, h('span', {}, 'Статус оплаты'), bind('payment', select('payment', [['', 'Любой'], ...Object.entries(PAYMENT)], filters.payment)))),
    total, body);
  load();
  return view;
}

/** Быстрый выбор участника по ФИО/телефону. */
function pickParticipant(onPick) {
  const results = h('ul', { class: 'list panel' });
  const search = input('q', '', { type: 'search', placeholder: 'ФИО или телефон', autocomplete: 'off' });
  const run = debounce(async () => {
    if (search.value.trim().length < 2) { setChildren(results); return; }
    const { participants } = await api('/participants', { query: { q: search.value, status: 'all' } });
    setChildren(results, ...participants.slice(0, 12).map(p => h('li', {},
      h('div', { class: 'grow' }, h('div', { class: 'title' }, p.full_name), h('div', { class: 'muted small' }, [p.phone, p.group_id ? `${groupDays(p)} ${p.start_time}` : null].filter(Boolean).join(' · '))),
      h('button', { class: 'btn btn-dark btn-sm', type: 'button', onclick: () => { closeModal(); setTimeout(() => onPick(p), 50); } }, 'Выбрать'))));
    if (!participants.length) setChildren(results, h('li', { class: 'muted' }, 'Никого не найдено'));
  }, 250);
  search.addEventListener('input', run);
  openModal('Выберите участника', h('div', { class: 'stack' }, h('label', { class: 'search' }, icon('search'), search), results), { size: 'small' });
}

/* ======================= Тренеры и доступы ======================= */

export async function viewCoaches() {
  const { coaches } = await api('/coaches');
  const users = ctx.permissions.manageSystem ? (await api('/users')).users : [];
  const groupsByCoach = id => ctx.groups.filter(g => g.coach_id === id);
  return h('div', {},
    pageHead('Команда', 'Тренеры', ctx.permissions.manageSystem && h('button', { class: 'btn btn-dark', onclick: () => coachForm() }, icon('plus'), 'Добавить тренера')),
    h('div', { class: 'group-cards', style: 'margin-bottom:28px' }, coaches.map(c => h('article', { class: 'group-card' },
      h('div', { style: 'display:flex;gap:14px;align-items:center' },
        c.image ? h('img', { src: c.image, alt: '', width: 56, height: 56, style: 'width:56px;height:56px;object-fit:cover;border-radius:2px;flex-shrink:0' }) : null,
        h('div', {}, h('div', { class: 'title', style: 'font-weight:700' }, c.name), h('div', { class: 'muted small' }, c.role))),
      h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, c.senior ? badge('Старший тренер', 'bronze') : null, c.active ? badge('Работает', 'ok') : badge('Не работает'), c.show_on_site ? badge('На сайте', 'info') : badge('Скрыт на сайте'), c.accounts?.length ? badge(`Вход: ${c.accounts.map(a => a.login).join(', ')}`) : badge('Нет доступа в CRM', 'warn')),
      h('div', { class: 'small' }, groupsByCoach(c.id).length ? `Группы: ${groupsByCoach(c.id).map(g => `${groupDays(g)} ${g.start_time}`).join('; ')}` : h('span', { class: 'muted' }, 'Группы не закреплены')),
      c.phone ? h('div', { class: 'small' }, c.phone) : null,
      ctx.permissions.manageSystem && h('div', { class: 'page-actions' },
        h('button', { class: 'btn btn-line btn-sm', onclick: () => coachForm(c) }, 'Изменить'),
        h('a', { class: 'btn btn-ghost btn-sm', href: `#/participants?coach=${c.id}` }, 'Участники'))))),
    ctx.permissions.manageSystem && h('section', { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', {}, 'Доступы в CRM'), h('button', { class: 'btn btn-dark btn-sm', onclick: () => userForm() }, icon('plus'), 'Новый доступ')),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, ['Имя', 'Логин', 'Роль', 'Карточка тренера', 'Финансы', 'Статус', ''].map(t => h('th', {}, t)))),
        h('tbody', {}, users.map(u => h('tr', { class: u.active ? '' : 'muted-row' },
          h('td', {}, h('b', {}, u.name)), h('td', {}, u.login), h('td', {}, ROLE[u.role]), h('td', { class: 'small' }, u.coach_name || '—'),
          h('td', {}, u.role === 'coach' ? (u.can_view_finance ? badge('Видит', 'warn') : badge('Нет')) : badge('Видит', 'ok')),
          h('td', {}, u.active ? badge('Активен', 'ok') : badge('Отключён')),
          h('td', {}, h('button', { class: 'btn btn-ghost btn-sm', onclick: () => userForm(u) }, 'Изменить')))))))),
    h('p', { class: 'muted small', style: 'margin-top:14px' }, 'Тренер видит только свои группы и их участников, отмечает посещения, но не удаляет участников и не видит финансы без разрешения. Администратор добавляет участников и оплаты, но не меняет настройки и доступы.'));
}

function coachForm(c = null) {
  const v = { role: 'Тренер по плаванию', active: true, show_on_site: true, senior: false, image: '/images/', ...(c || {}) };
  const form = h('form', { class: 'form' },
    !c && field('ID (латиница)', input('id', '', { required: true, pattern: '[a-zA-Z0-9_-]{1,80}', placeholder: 'ivanov' })),
    field('ФИО', input('name', v.name, { required: true, minlength: 2 }), { required: true }),
    h('div', { class: 'form-row' }, field('Должность', input('role', v.role, { required: true })), field('Телефон', input('phone', v.phone, { type: 'tel' }))),
    field('Фото', input('image', v.image), { hint: 'Путь вида /images/coach-erik.png или https-ссылка' }),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'senior', checked: v.senior }), 'Старший тренер (крупная карточка на сайте)'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: v.active }), 'Работает — доступен для записи'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'show_on_site', checked: v.show_on_site }), 'Показывать на сайте'),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить')));
  bindSubmit(form, async data => {
    if (data.image === '/images/') data.image = '';
    if (c) await api(`/coaches/${c.id}`, { method: 'PATCH', body: data }); else await api('/coaches', { method: 'POST', body: data });
    closeModal(); toast('Тренер сохранён. Сайт обновится автоматически.', 'ok'); await loadContext(); go('/coaches');
  });
  openModal(c ? c.name : 'Новый тренер', form);
}

function userForm(u = null) {
  const v = { role: 'coach', active: true, can_view_finance: false, ...(u || {}) };
  const form = h('form', { class: 'form' },
    h('div', { class: 'form-row' },
      field('Имя', input('name', v.name, { required: true }), { required: true }),
      !u ? field('Логин', input('login', '', { required: true, pattern: '[a-zA-Z0-9_.\\-]{3,40}', autocapitalize: 'none', autocomplete: 'off' }), { required: true }) : field('Логин', input('login_view', v.login, { disabled: true }))),
    h('div', { class: 'form-row' },
      field('Роль', select('role', Object.entries(ROLE), v.role)),
      field('Карточка тренера', select('coach_id', [['', 'Нет'], ...ctx.coaches.map(c => [c.id, c.name])], v.coach_id), { hint: 'Для тренера — обязательно: определяет его группы' })),
    field(u ? 'Новый пароль' : 'Пароль', input('password', '', { type: 'password', minlength: 8, required: !u, autocomplete: 'new-password' }), { hint: u ? 'Оставьте пустым, чтобы не менять' : 'Минимум 8 символов. Передайте сотруднику лично.' }),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'can_view_finance', checked: v.can_view_finance }), 'Тренер видит оплаты и финансовые отчёты'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: v.active }), 'Доступ включён'),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-line', type: 'button', onclick: closeModal }, 'Отмена'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить')));
  bindSubmit(form, async data => {
    delete data.login_view;
    data.coach_id = data.coach_id || null;
    if (u) await api(`/users/${u.id}`, { method: 'PATCH', body: data }); else await api('/users', { method: 'POST', body: data });
    closeModal(); toast('Доступ сохранён', 'ok'); go('/coaches');
  });
  openModal(u ? `Доступ · ${u.login}` : 'Новый доступ в CRM', form);
}

/* ======================= Отчёты ======================= */

const REPORTS = [
  ['participants', 'Список участников'], ['balances', 'Остатки занятий'], ['attendance', 'Посещаемость по группам'],
  ['visits', 'Журнал посещений'], ['payments', 'Оплаты', p => p.finance], ['load', 'Загрузка групп'],
];

export async function viewReports({ query }) {
  const filters = { kind: 'balances', from: addDays(ctx.today, -29), to: ctx.today, coach: '', group: '', status: '', payment: '', balance: '', ...query };
  const kinds = REPORTS.filter(([, , when]) => !when || when(ctx.permissions));
  const body = h('div', {});
  const controls = h('div', { class: 'toolbar' });
  const load = async () => {
    setQuery(filters);
    renderControls();
    setChildren(body, h('p', { class: 'empty' }, 'Формируем отчёт…'));
    try {
      const report = await api(`/reports/${filters.kind}`, { query: filters });
      setChildren(body, h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, report.title), h('span', { class: 'muted small' }, `${report.rows.length} ${plural(report.rows.length, 'строка', 'строки', 'строк')}`)),
        report.rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, report.columns.map(c => h('th', {}, c)))),
          h('tbody', {}, report.rows.map(r => h('tr', {}, r.map(cell => h('td', { class: typeof cell === 'number' ? 'num' : '' }, cell === null || cell === '' ? '—' : String(cell)))))))) : h('p', { class: 'empty' }, 'Нет данных за выбранный период.')));
    } catch (error) { setChildren(body, h('p', { class: 'empty' }, error.message)); }
  };
  const bind = (name, el) => { el.addEventListener('change', () => { filters[name] = el.value; load(); }); return el; };
  const usesPeriod = () => ['attendance', 'visits', 'payments'].includes(filters.kind);
  function renderControls() {
    setChildren(controls,       usesPeriod() ? periodInputs(filters, load) : null,
      ['attendance'].includes(filters.kind) && ctx.permissions.seeAll ? h('label', { class: 'field', style: 'flex:0 1 200px' }, h('span', {}, 'Тренер'), bind('coach', select('coach', [['', 'Все'], ...ctx.coaches.map(c => [c.id, c.name])], filters.coach))) : null,
      ['attendance', 'participants', 'balances'].includes(filters.kind) ? h('label', { class: 'field', style: 'flex:0 1 220px' }, h('span', {}, 'Группа'), bind('group', select('group', [['', 'Все'], ...ctx.groups.map(g => [g.id, `${g.audience === 'children' ? 'Дети' : 'Взр.'} · ${groupDays(g)} ${g.start_time}`])], filters.group))) : null,
      filters.kind === 'balances' ? h('label', { class: 'field', style: 'flex:0 1 180px' }, h('span', {}, 'Остаток'), bind('balance', select('balance', [['', 'Все'], ['0', '0'], ['low', '1–2'], ['ok', '3 и более']], filters.balance))) : null,
      filters.kind === 'payments' ? h('label', { class: 'field', style: 'flex:0 1 200px' }, h('span', {}, 'Статус оплаты'), bind('payment', select('payment', [['', 'Любой'], ...Object.entries(PAYMENT)], filters.payment))) : null);
  }
  return h('div', {}, (load(), null),
    pageHead('Сводки', 'Отчёты', h('button', { class: 'btn btn-dark', onclick: () => download(`/export/${filters.kind}`, filters) }, icon('download'), 'Выгрузить в Excel')),
    h('div', { class: 'chips', style: 'margin-bottom:16px' }, kinds.map(([kind, label]) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(filters.kind === kind), onclick: event => {
      filters.kind = kind;
      event.currentTarget.parentElement.querySelectorAll('.chip').forEach(chip => chip.setAttribute('aria-pressed', String(chip === event.currentTarget)));
      load();
    } }, label))),
    controls, body);
}

/* ======================= Заявки с сайта ======================= */

const LEAD_STATUS = { new: ['Новая', 'warn'], contacted: ['Связались', 'info'], converted: ['Оформлена', 'ok'], rejected: ['Отказ', ''] };

export async function viewLeads({ query }) {
  const tab = query.tab === 'events' ? 'events' : 'leads';
  const status = query.status || (tab === 'leads' ? 'new' : '');
  const content = tab === 'leads' ? await leadsList(status) : await eventList();
  return h('div', {},
    pageHead('Сайт → CRM', 'Заявки с сайта'),
    h('div', { class: 'tabs', style: 'margin-bottom:16px' },
      h('button', { 'aria-selected': String(tab === 'leads'), onclick: () => go('/leads') }, 'Запись в группы'),
      h('button', { 'aria-selected': String(tab === 'events'), onclick: () => go('/leads', { tab: 'events' }) }, 'Турнир LEONIDAS')),
    tab === 'leads' ? h('div', { class: 'chips', style: 'margin-bottom:16px' }, [['new', 'Новые'], ['contacted', 'Связались'], ['converted', 'Оформлены'], ['rejected', 'Отказ'], ['all', 'Все']].map(([value, label]) => h('button', { class: 'chip', 'aria-pressed': String(status === value), onclick: () => go('/leads', { status: value }) }, label))) : null,
    content);
}

async function leadsList(status) {
  const { leads } = await api('/leads', { query: { status } });
  const reload = () => { refreshCounts(); go('/leads', { status }); };
  if (!leads.length) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, 'Заявок нет. Новые заявки с формы записи на сайте появляются здесь автоматически.'));
  return h('div', { class: 'stack', style: 'gap:12px' }, leads.map(l => {
    let digits = l.phone.replace(/\D/g, '');
    if (digits.length === 11 && digits[0] === '8') digits = `7${digits.slice(1)}`;
    const [label, tone] = LEAD_STATUS[l.status];
    return h('article', { class: 'panel panel-pad', style: 'display:grid;gap:12px' },
      h('div', { style: 'display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap' },
        h('div', {},
          h('div', { style: 'font-weight:700;font-size:17px' }, l.participant_name && l.participant_name !== l.name ? `${l.participant_name}${l.age != null ? `, ${l.age} ${plural(l.age, 'год', 'года', 'лет')}` : ''}` : l.name),
          h('div', { class: 'muted small' }, l.participant_name && l.participant_name !== l.name ? `Контакт: ${l.name} · ` : '', l.phone)),
        h('div', { style: 'display:flex;gap:6px;align-items:flex-start;flex-wrap:wrap' }, badge(label, tone), h('span', { class: 'muted small' }, fmtDateTime(l.created_at)))),
      h('div', { class: 'small' }, h('b', {}, 'Группа: '), l.group_description || '—', ' · ', h('b', {}, 'Уровень: '), l.experience === 'beginner' ? 'начинающий' : 'уверенно держится на воде', ' · ', h('b', {}, 'Тренер: '), l.coach_name || 'помочь с выбором'),
      l.note ? h('div', { class: 'small muted' }, `Заметка: ${l.note}`) : null,
      h('div', { class: 'page-actions' },
        h('a', { class: 'btn btn-line btn-sm', href: `tel:+${digits}` }, icon('phone'), 'Позвонить'),
        h('a', { class: 'btn btn-line btn-sm', href: `https://wa.me/${digits}`, target: '_blank', rel: 'noopener' }, icon('chat'), 'WhatsApp'),
        l.status !== 'converted' && h('button', { class: 'btn btn-dark btn-sm', onclick: () => participantForm(null, p => { refreshCounts(); go(`/participants/${p.id}`); }, {
          leadId: l.id,
          prefill: { full_name: l.participant_name || l.name, phone: l.phone, parent_name: l.participant_name && l.participant_name !== l.name ? l.name : '', group_id: l.group_id, coach_id: l.coach_id, comment: `Заявка с сайта ${fmtDate(l.created_at)}. Уровень: ${l.experience === 'beginner' ? 'начинающий' : 'уверенный'}.${l.age != null ? ` Возраст при записи: ${l.age}.` : ''}`, payment_status: 'trial' },
        }) }, icon('plus'), 'Оформить участника'),
        l.status === 'converted' && l.participant_id && h('a', { class: 'btn btn-ghost btn-sm', href: `#/participants/${l.participant_id}` }, 'Открыть карточку →'),
        l.status === 'new' && h('button', { class: 'btn btn-line btn-sm', onclick: () => leadStatus(l, 'contacted', reload) }, 'Связались'),
        !['converted', 'rejected'].includes(l.status) && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => leadStatus(l, 'rejected', reload) }, 'Отказ'),
        l.status === 'rejected' && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => leadStatus(l, 'new', reload) }, 'Вернуть в новые')));
  }));
}

async function leadStatus(lead, status, reload) {
  const note = status === 'new' ? lead.note : await ask(status === 'rejected' ? 'Отказ' : 'Связались', 'Можно оставить заметку.', { input: { label: 'Заметка', placeholder: 'Например: перезвонить в понедельник' }, confirmLabel: 'Сохранить' });
  if (note === null) return;
  try { await api(`/leads/${lead.id}`, { method: 'PATCH', body: { status, note: note || lead.note } }); reload(); } catch (e) { showError(e); }
}

async function eventList() {
  const { registrations } = await api('/event-registrations');
  if (!registrations.length) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, 'Регистраций на турнир пока нет.'));
  const { distanceLabel } = await import('/src/events-data.js');
  const set = async (r, status) => { try { await api(`/event-registrations/${r.id}`, { method: 'PATCH', body: { status } }); refreshCounts(); go('/leads', { tab: 'events' }); } catch (e) { showError(e); } };
  return h('div', { class: 'panel table-wrap' }, h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['Участник', 'Зачёт', 'Телефон', 'Дистанции', 'Статус', ''].map(t => h('th', {}, t)))),
    h('tbody', {}, registrations.map(r => h('tr', {},
      h('td', {}, h('b', {}, r.name), h('div', { class: 'muted small' }, `${fmtDate(r.birth_date)} · ${fmtDateTime(r.created_at)}`)),
      h('td', { class: 'small' }, `${r.gender === 'male' ? 'Мужчины' : 'Женщины'} · ${r.age_group}`),
      h('td', { class: 'small nowrap' }, r.phone),
      h('td', { class: 'small' }, r.distances.map(d => distanceLabel(d) || d).join('; ')),
      h('td', {}, badge({ new: 'Новая', confirmed: 'Подтверждена', rejected: 'Отклонена' }[r.status], { new: 'warn', confirmed: 'ok', rejected: '' }[r.status])),
      h('td', { class: 'nowrap' }, r.status !== 'confirmed' && h('button', { class: 'btn btn-dark btn-sm', onclick: () => set(r, 'confirmed') }, 'Подтвердить'), ' ',
        r.status === 'new' && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => set(r, 'rejected') }, 'Отклонить')))))));
}

/* ======================= Настройки ======================= */

const SETTING_LABELS = {
  brandName: 'Название клуба', coachName: 'Старший тренер', heroTitle: 'Заголовок на главной', heroDescription: 'Подзаголовок на главной',
  childrenTitle: 'Дети — заголовок', childrenDescription: 'Дети — описание', adultsTitle: 'Взрослые — заголовок', adultsDescription: 'Взрослые — описание',
  coachIntro: 'Текст о старшем тренере', location: 'Город', phone: 'Телефон', whatsapp: 'WhatsApp (только цифры)', instagram: 'Instagram (ссылка)',
  childrenPrice: 'Цена для детей', adultsPrice: 'Цена для взрослых', contactNote: 'Примечание в контактах',
};

export async function viewSettings() {
  const [{ keys, settings }, { entries }] = await Promise.all([api('/settings'), api('/audit', { query: { limit: 100 } })]);
  const siteForm = h('form', { class: 'form' },
    h('div', { class: 'form-row' }, keys.map(key => field(SETTING_LABELS[key] || key, /Description|Intro|Note/.test(key) ? h('textarea', { class: 'input', name: key, maxlength: 2000 }, settings[key] || '') : input(key, settings[key] || '', { maxlength: 2000 })))),
    h('div', { class: 'form-actions' }, h('a', { class: 'btn btn-line', href: '/', target: '_blank' }, 'Открыть сайт ↗'), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Сохранить тексты сайта')));
  bindSubmit(siteForm, async data => { await api('/settings', { method: 'PUT', body: data }); toast('Тексты сайта сохранены', 'ok'); });

  const directions = h('ul', { class: 'list' }, ctx.directions.map(d => h('li', {},
    h('span', { class: 'grow title' }, d.name), d.active ? badge('Используется', 'ok') : badge('Скрыто'),
    h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { await api(`/directions/${d.id}`, { method: 'PATCH', body: { active: !d.active } }).catch(showError); await loadContext(); go('/settings'); } }, d.active ? 'Скрыть' : 'Вернуть'))));
  const newDirection = h('form', { class: 'toolbar', style: 'padding:14px 22px;margin:0' }, input('name', '', { placeholder: 'Новое направление', required: true, style: 'flex:1' }), h('button', { class: 'btn btn-dark', type: 'submit' }, 'Добавить'));
  newDirection.addEventListener('submit', async event => { event.preventDefault(); try { await api('/directions', { method: 'POST', body: { name: newDirection.elements.name.value } }); await loadContext(); go('/settings'); } catch (e) { showError(e); } });

  const fileInput = h('input', { type: 'file', accept: '.csv,text/csv,.txt', class: 'input' });
  const importResult = h('div', { class: 'small' });
  const importButton = h('button', { class: 'btn btn-dark', type: 'button', onclick: async () => {
    const file = fileInput.files[0];
    if (!file) { toast('Выберите файл CSV', 'bad'); return; }
    importButton.disabled = true;
    try {
      const result = await api('/import/participants', { method: 'POST', body: { csv: await file.text() } });
      setChildren(importResult, h('p', { class: 'alert info' }, `Добавлено участников: ${result.created}`), ...result.errors.map(e => h('p', { class: 'muted' }, e)));
    } catch (e) { showError(e); } finally { importButton.disabled = false; }
  } }, 'Импортировать');

  return h('div', {},
    pageHead('Владелец', 'Настройки'),
    h('div', { class: 'stack' },
      h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Тексты и контакты сайта')), h('div', { class: 'panel-pad' }, siteForm)),
      h('div', { class: 'grid-2' },
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Направления')), directions, newDirection),
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Импорт и резервные копии')),
          h('div', { class: 'panel-pad stack', style: 'gap:12px' },
            h('p', { class: 'small' }, 'Импорт базы из Excel: сохраните таблицу как «CSV (разделитель — точка с запятой)». Столбцы: ФИО, Дата рождения (ДД.ММ.ГГГГ), Телефон, Группа (ID или название), Всего занятий, Пройдено, Комментарий.'),
            fileInput, h('div', {}, importButton), importResult,
            h('p', { class: 'small muted' }, 'Резервная копия базы: команда npm run db:backup на сервере (хранятся 30 последних копий в папке backups). Выгрузки в Excel — в разделе «Отчёты».')))),
      h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Журнал изменений')),
        h('ul', { class: 'list' }, entries.map(e => h('li', {},
          h('div', { class: 'grow small' }, h('b', {}, e.user_name || 'Сайт / система'), ' — ', describeAction(e), e.full_name ? [' · ', h('a', { href: `#/participants/${e.participant_id}` }, e.full_name)] : ` · ${e.entity}`),
          h('span', { class: 'muted small nowrap' }, fmtDateTime(e.created_at))))))));
}
