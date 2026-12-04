import { createApp } from './app.mjs';
import { pool } from './db.mjs';
import { seed } from './seed.mjs';
import { retryNotifications } from './telegram.mjs';
import { flushCrmLog } from './crm-log.mjs';
import { cleanupLimits } from './limits.mjs';

const port = Number(process.env.PORT || 4180);
// В Docker слушаем все интерфейсы контейнера; наружу порт открывает только compose.
const host = process.env.HOST || '127.0.0.1';

/** Ждём базу: после перезагрузки VPS Postgres может подняться позже приложения. */
async function waitForDatabase(attempts = 30) {
  for (let i = 1; ; i++) {
    try { await pool.query('SELECT 1'); return; }
    catch (error) {
      if (i >= attempts) throw error;
      console.log(`База недоступна (${error.code || error.message}), повтор через 2 с…`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
}

await waitForDatabase();
// Миграции + недостающие справочники и владелец. Существующие данные не меняются.
await seed();

const server = createApp();
server.listen(port, host, () => {
  console.log(`Сайт: http://${host}:${port}/`);
  console.log(`CRM:  http://${host}:${port}/crm`);
});

// Раз в 5 минут: повтор недоставленных уведомлений Telegram и очистка старых лимитов и сессий.
const retry = setInterval(() => {
  retryNotifications().catch(error => console.error('[telegram]', error.message));
  cleanupLimits().catch(error => console.error('[limits]', error.message));
}, 5 * 60 * 1000);

// Раз в минуту: новые записи журнала CRM одним сообщением в Telegram.
let logError = '';
const crmLog = setInterval(() => {
  flushCrmLog().then(() => { logError = ''; }).catch(error => {
    // Одна строка в лог на серию одинаковых ошибок, а не каждую минуту.
    if (error.message !== logError) console.error('[crm-log]', error.message);
    logError = error.message;
  });
}, 60 * 1000);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    clearInterval(retry);
    clearInterval(crmLog);
    server.close(() => pool.end().then(() => process.exit(0)));
  });
}
