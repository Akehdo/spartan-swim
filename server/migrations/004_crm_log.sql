-- Курсор отправки журнала CRM в Telegram (server/crm-log.mjs): до какой записи audit_log уже отправлено.
CREATE TABLE notification_cursor (
  name    text PRIMARY KEY,
  last_id bigint NOT NULL
);
