import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { currentUser, sameOrigin } from './auth.mjs';
import { mountCrm } from './crm-api.mjs';
import { pool } from './db.mjs';
import { createRouter, fail, HttpError, readBody, sendFile, sendJson } from './http.mjs';
import { mountPublic } from './public-api.mjs';

const root = path.resolve(import.meta.dirname, '..');
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

/** Статика: сайт (/, /events, /src, /images) и CRM (/crm). Только перечисленные пути. */
function staticFile(pathname) {
  if (pathname === '/' || pathname === '/index.html') return 'index.html';
  if (pathname === '/events' || pathname === '/events.html') return 'events.html';
  if (pathname === '/crm' || pathname === '/crm/') return 'crm/index.html';
  if (/^\/crm\/[\w.-]+\.(?:js|css|svg)$/.test(pathname)) return pathname.slice(1);
  if (/^\/src\/[\w.-]+\.(?:js|css)$/.test(pathname)) return pathname.slice(1);
  if (/^\/(?:images|fonts)\/[\w./-]+$/.test(pathname) && !pathname.includes('..')) return `public${pathname}`;
  if (pathname === '/favicon.svg') return 'public/favicon.svg';
  return null;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

export function createApp() {
  const router = createRouter();
  mountPublic(router);
  mountCrm(router);

  return http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { res.writeHead(400).end(); return; }
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      try {
        const match = router.match(req.method, pathname);
        if (match === 'method') fail(405, 'METHOD', 'Метод не поддерживается.');
        if (!match) fail(404, 'NOT_FOUND', 'Неизвестный запрос.');
        // Публичные формы сайта шлют text/plain (как к Apps Script) — принимаем оба типа.
        if (pathname.startsWith('/api/crm/')) sameOrigin(req);
        req.query = Object.fromEntries(url.searchParams);
        req.params = match.params;
        req.body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req, pathname.includes('/import/') ? 3_000_000 : 64 * 1024) : {};
        if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) fail(400, 'INVALID_JSON', 'Некорректный формат запроса.');
        req.user = pathname.startsWith('/api/crm/') ? await currentUser(req) : null;
        let result;
        for (const handler of match.handlers) result = await handler(req, res);
        if (result?.$file) return sendFile(res, result.$file.name, result.$file.type, result.$file.body);
        return sendJson(res, 200, { ok: true, ...result });
      } catch (error) {
        if (error instanceof HttpError) return sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message, ...error.extra } });
        if (error.code === '23505') return sendJson(res, 409, { ok: false, error: { code: 'CONFLICT', message: 'Такая запись уже есть.' } });
        if (error.code === '23503') return sendJson(res, 400, { ok: false, error: { code: 'INVALID_REFERENCE', message: 'Связанная запись не найдена.' } });
        console.error(`[api] ${req.method} ${pathname}:`, error.message);
        return sendJson(res, 500, { ok: false, error: { code: 'SERVER_ERROR', message: 'Ошибка сервера. Попробуйте ещё раз.' } });
      }
    }

    // Проверка живости для Docker healthcheck: сервер отвечает и база доступна.
    if (pathname === '/healthz') {
      try { await pool.query('SELECT 1'); return sendJson(res, 200, { ok: true }); }
      catch { return sendJson(res, 503, { ok: false }); }
    }

    // Сайт, открытый с этого сервера, работает через Postgres API, а не Google Apps Script.
    if (pathname === '/site-config.json') return sendJson(res, 200, { apiUrl: '/api/public' });

    const file = staticFile(pathname);
    if (!file || req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(404, SECURITY_HEADERS).end('Not found'); return; }
    const absolute = path.resolve(root, file);
    if (!absolute.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
    try {
      if (!(await stat(absolute)).isFile()) throw new Error();
      res.writeHead(200, { 'Content-Type': mime[path.extname(absolute)] || 'application/octet-stream', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      res.end(req.method === 'HEAD' ? undefined : await readFile(absolute));
    } catch { res.writeHead(404, SECURITY_HEADERS).end('Not found'); }
  });
}
