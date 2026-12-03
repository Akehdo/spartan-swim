-- Spartan Swim: CRM учёта участников + данные сайта (расписание, тренеры, тексты, заявки).

CREATE TABLE settings (
  key   text PRIMARY KEY,
  value text NOT NULL DEFAULT ''
);

-- Тренеры: публичная карточка на сайте и закрепление групп в CRM.
CREATE TABLE coaches (
  id         text PRIMARY KEY CHECK (id ~ '^[a-zA-Z0-9_-]{1,80}$'),
  name       text NOT NULL CHECK (length(name) BETWEEN 2 AND 150),
  role       text NOT NULL DEFAULT 'Тренер по плаванию',
  image      text NOT NULL DEFAULT '',
  phone      text NOT NULL DEFAULT '',
  senior     boolean NOT NULL DEFAULT false,
  active     boolean NOT NULL DEFAULT true,
  show_on_site boolean NOT NULL DEFAULT true,
  sort       integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            serial PRIMARY KEY,
  login         text NOT NULL UNIQUE CHECK (login ~ '^[a-zA-Z0-9_.-]{3,40}$'),
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('owner', 'admin', 'coach')),
  coach_id      text REFERENCES coaches(id) ON DELETE SET NULL,
  can_view_finance boolean NOT NULL DEFAULT false,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE directions (
  id     serial PRIMARY KEY,
  name   text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true
);

-- Группа = слот расписания на сайте. public_signup=false скрывает её из записи (например, «Мастер»).
CREATE TABLE groups (
  id           text PRIMARY KEY CHECK (id ~ '^[a-zA-Z0-9_-]{1,100}$'),
  name         text NOT NULL DEFAULT '',
  audience     text NOT NULL CHECK (audience IN ('children', 'adults')),
  direction_id integer REFERENCES directions(id) ON DELETE SET NULL,
  coach_id     text REFERENCES coaches(id) ON DELETE SET NULL,
  days         text[] NOT NULL CHECK (cardinality(days) > 0 AND days <@ ARRAY['mon','tue','wed','thu','fri','sat','sun']),
  start_time   text NOT NULL CHECK (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_time     text NOT NULL CHECK (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  level        text NOT NULL DEFAULT 'all' CHECK (level IN ('all', 'master')),
  capacity     integer CHECK (capacity IS NULL OR capacity > 0),
  active       boolean NOT NULL DEFAULT true,
  show_on_site boolean NOT NULL DEFAULT true,
  sort         integer NOT NULL DEFAULT 0,
  CHECK (end_time > start_time)
);

CREATE TABLE participants (
  id             serial PRIMARY KEY,
  full_name      text NOT NULL CHECK (length(full_name) BETWEEN 2 AND 150),
  birth_date     date,
  phone          text NOT NULL DEFAULT '',
  parent_name    text NOT NULL DEFAULT '',
  direction_id   integer REFERENCES directions(id) ON DELETE SET NULL,
  coach_id       text REFERENCES coaches(id) ON DELETE SET NULL,
  group_id       text REFERENCES groups(id) ON DELETE SET NULL,
  payment_status text NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('paid', 'pending', 'debt', 'trial', 'free')),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'left')),
  comment        text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX participants_group_idx ON participants(group_id);
CREATE INDEX participants_coach_idx ON participants(coach_id);
CREATE INDEX participants_search_idx ON participants(lower(full_name));

-- Каждый купленный абонемент хранится отдельно; текущий — последний по дате начала.
CREATE TABLE subscriptions (
  id             serial PRIMARY KEY,
  participant_id integer NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  lessons_total  integer NOT NULL CHECK (lessons_total BETWEEN 0 AND 500),
  price          numeric(12,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  starts_on      date NOT NULL DEFAULT current_date,
  ends_on        date,
  comment        text NOT NULL DEFAULT '',
  created_by     integer REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on IS NULL OR ends_on >= starts_on)
);
CREATE INDEX subscriptions_participant_idx ON subscriptions(participant_id, starts_on DESC, id DESC);

-- Заморозка: посещения в эти даты не списываются.
CREATE TABLE freezes (
  id              serial PRIMARY KEY,
  subscription_id integer NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  starts_on       date NOT NULL,
  ends_on         date NOT NULL,
  reason          text NOT NULL DEFAULT '',
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);

-- Отдельная запись на каждое посещение. Отмена не удаляет строку, а помечает её.
CREATE TABLE attendance (
  id              serial PRIMARY KEY,
  participant_id  integer NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  subscription_id integer REFERENCES subscriptions(id) ON DELETE SET NULL,
  group_id        text REFERENCES groups(id) ON DELETE SET NULL,
  session_date    date NOT NULL,
  extra           boolean NOT NULL DEFAULT false,
  over_limit      boolean NOT NULL DEFAULT false,
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz,
  cancelled_by    integer REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason   text
);
-- Защита от дублей: одна действующая отметка на участника за тренировку группы в этот день.
CREATE UNIQUE INDEX attendance_once_idx ON attendance(participant_id, coalesce(group_id, ''), session_date)
  WHERE cancelled_at IS NULL AND NOT extra;
CREATE INDEX attendance_participant_idx ON attendance(participant_id, session_date DESC);
CREATE INDEX attendance_sub_idx ON attendance(subscription_id) WHERE cancelled_at IS NULL;

-- Ручная корректировка владельцем: lessons — изменить «всего занятий», used — «пройдено».
CREATE TABLE adjustments (
  id              serial PRIMARY KEY,
  subscription_id integer NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('lessons', 'used')),
  delta           integer NOT NULL CHECK (delta <> 0),
  reason          text NOT NULL CHECK (length(reason) >= 2),
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id              serial PRIMARY KEY,
  participant_id  integer NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  subscription_id integer REFERENCES subscriptions(id) ON DELETE SET NULL,
  amount          numeric(12,2) NOT NULL CHECK (amount > 0),
  paid_on         date NOT NULL DEFAULT current_date,
  method          text NOT NULL DEFAULT 'cash' CHECK (method IN ('cash', 'card', 'kaspi', 'transfer', 'other')),
  comment         text NOT NULL DEFAULT '',
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_participant_idx ON payments(participant_id, paid_on DESC);
CREATE INDEX payments_date_idx ON payments(paid_on);

-- Заявки с сайта (форма записи). Попадают в CRM и превращаются в карточку участника.
CREATE TABLE leads (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id       text NOT NULL UNIQUE,
  name             text NOT NULL,
  phone            text NOT NULL,
  participant_name text NOT NULL DEFAULT '',
  age              integer,
  experience       text NOT NULL,
  group_id         text REFERENCES groups(id) ON DELETE SET NULL,
  group_description text NOT NULL DEFAULT '',
  coach_id         text REFERENCES coaches(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'converted', 'rejected')),
  participant_id   integer REFERENCES participants(id) ON DELETE SET NULL,
  note             text NOT NULL DEFAULT '',
  telegram_status  text NOT NULL DEFAULT 'pending',
  telegram_attempts integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_status_idx ON leads(status, created_at DESC);

-- Регистрации на турнир со страницы «События».
CREATE TABLE event_registrations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id      text NOT NULL UNIQUE,
  event_id        text NOT NULL,
  event_title     text NOT NULL,
  name            text NOT NULL,
  gender          text NOT NULL CHECK (gender IN ('male', 'female')),
  birth_date      date NOT NULL,
  age_on_event_day integer NOT NULL,
  age_group       text NOT NULL,
  phone           text NOT NULL,
  distances       text[] NOT NULL,
  status          text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'confirmed', 'rejected')),
  telegram_status text NOT NULL DEFAULT 'pending',
  telegram_attempts integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Журнал аудита: кто, когда и что изменил.
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  user_id    integer REFERENCES users(id) ON DELETE SET NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text,
  participant_id integer REFERENCES participants(id) ON DELETE CASCADE,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_created_idx ON audit_log(created_at DESC);
CREATE INDEX audit_participant_idx ON audit_log(participant_id, created_at DESC);

-- Ограничение частоты заявок с одного телефона (вместо CacheService Apps Script).
CREATE TABLE rate_limits (
  key        text PRIMARY KEY,
  count      integer NOT NULL,
  expires_at timestamptz NOT NULL
);

-- Сводка по текущему абонементу каждого участника: всего / пройдено / осталось.
CREATE VIEW participant_balance AS
SELECT p.id AS participant_id,
       s.id AS subscription_id,
       s.starts_on, s.ends_on, s.price,
       coalesce(s.lessons_total, 0) + coalesce(adj.lessons, 0) AS lessons_total,
       coalesce(att.used, 0) + coalesce(adj.used, 0) AS lessons_used,
       coalesce(s.lessons_total, 0) + coalesce(adj.lessons, 0) - coalesce(att.used, 0) - coalesce(adj.used, 0) AS lessons_left,
       fr.frozen_until
FROM participants p
LEFT JOIN LATERAL (
  SELECT * FROM subscriptions s WHERE s.participant_id = p.id ORDER BY s.starts_on DESC, s.id DESC LIMIT 1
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
