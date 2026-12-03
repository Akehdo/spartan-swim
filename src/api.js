/** Собственный сервер (Postgres): путь на том же сайте, например /api/public. */
export function isLocalApi(value) {
  return typeof value === 'string' && /^\/api\/[a-z0-9/-]+$/.test(value) && !value.includes('//');
}

/** Google Apps Script: прежний вариант для статического хостинга без своего сервера. */
export function validEndpoint(value) {
  if (isLocalApi(value)) return true;
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'script.google.com' &&
      /^\/macros\/s\/[\w-]+\/exec$/.test(url.pathname) && !url.search && !url.hash;
  } catch { return false; }
}

/** Адрес API из site-config.json: сервер CRM важнее Apps Script. */
export function endpointFromConfig(config) {
  if (isLocalApi(config?.apiUrl)) return config.apiUrl;
  if (validEndpoint(config?.appsScriptUrl)) return config.appsScriptUrl;
  return '';
}

const LOCAL_ACTIONS = { register: 'register', event_register: 'event-register' };

export async function apiRequest(endpoint, payload, { method = 'GET', signal } = {}) {
  if (!validEndpoint(endpoint)) throw new Error('Онлайн-запись пока не подключена. Напишите тренеру в WhatsApp.');
  const local = isLocalApi(endpoint);
  let url;
  if (local) {
    const action = method === 'GET' ? 'bootstrap' : LOCAL_ACTIONS[payload?.action];
    if (!action) throw new Error('Неизвестный запрос.');
    url = new URL(`${endpoint}/${action}`, globalThis.location?.origin || 'http://localhost');
  } else {
    url = new URL(endpoint);
    if (method === 'GET') url.searchParams.set('action', 'bootstrap');
  }
  const response = await fetch(url, {
    method, signal,
    redirect: 'follow',
    // Apps Script: text/plain без CORS preflight. Свой сервер принимает JSON.
    ...(method === 'POST' ? { headers: { 'Content-Type': local ? 'application/json' : 'text/plain;charset=UTF-8' }, body: JSON.stringify(payload) } : {}),
  });
  let result;
  try { result = await response.json(); }
  catch { result = null; }
  // Свой сервер отвечает 4xx с понятным текстом ошибки — показываем его посетителю.
  if (!response.ok && !(local && result?.error?.message)) throw new Error('Сервис записи временно недоступен. Попробуйте ещё раз или напишите тренеру.');
  if (!result) throw new Error('Сервис записи не ответил. Попробуйте ещё раз или напишите тренеру.');
  if (result?.ok !== true) throw new Error(result?.error?.message || 'Не удалось отправить заявку. Попробуйте ещё раз.');
  return result;
}
