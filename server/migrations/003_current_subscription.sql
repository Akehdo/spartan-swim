-- Текущий абонемент — последний уже начавшийся. Продление «на следующий месяц» с будущей датой
-- начала не обнуляет остаток старого абонемента до своего старта.
CREATE OR REPLACE VIEW participant_balance AS
SELECT p.id AS participant_id,
       s.id AS subscription_id,
       s.starts_on, s.ends_on, s.price,
       coalesce(s.lessons_total, 0) + coalesce(adj.lessons, 0) AS lessons_total,
       coalesce(att.used, 0) + coalesce(adj.used, 0) AS lessons_used,
       coalesce(s.lessons_total, 0) + coalesce(adj.lessons, 0) - coalesce(att.used, 0) - coalesce(adj.used, 0) AS lessons_left,
       fr.frozen_until
FROM participants p
LEFT JOIN LATERAL (
  SELECT * FROM subscriptions s WHERE s.participant_id = p.id
  ORDER BY (s.starts_on <= current_date) DESC, s.starts_on DESC, s.id DESC LIMIT 1
) s ON true
LEFT JOIN LATERAL (
  SELECT count(*)::int AS used FROM attendance a WHERE a.subscription_id = s.id AND a.cancelled_at IS NULL
) att ON true
LEFT JOIN LATERAL (
  SELECT sum(delta) FILTER (WHERE kind = 'lessons')::int AS lessons,
         sum(delta) FILTER (WHERE kind = 'used')::int AS used
  FROM adjustments WHERE subscription_id = s.id
) adj ON true
LEFT JOIN LATERAL (
  SELECT max(ends_on) AS frozen_until FROM freezes f
  WHERE f.subscription_id = s.id AND current_date BETWEEN f.starts_on AND f.ends_on
) fr ON true;

-- Просроченные ограничения частоты заявок и входа больше не нужны.
CREATE INDEX IF NOT EXISTS rate_limits_expires_idx ON rate_limits(expires_at);
