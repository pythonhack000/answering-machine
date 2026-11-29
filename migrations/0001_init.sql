-- 0001_init.sql
PRAGMA foreign_keys = ON;

CREATE TABLE owner (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  pin_hash    BLOB NOT NULL,          -- PBKDF2-HMAC-SHA-256 output
  pin_salt    BLOB NOT NULL,          -- per install
  pin_iter    INTEGER NOT NULL,
  link_hash   BLOB NOT NULL,          -- SHA-256 of the deck link token
  created_at  INTEGER NOT NULL
);

CREATE TABLE settings (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  owner_lang    TEXT NOT NULL DEFAULT 'en'     CHECK (owner_lang IN ('en','ru','tg')),
  default_rule  TEXT NOT NULL DEFAULT 'answer' CHECK (default_rule IN ('answer','ignore','haunt')),
  haunt_enabled INTEGER NOT NULL DEFAULT 1,
  quiet_json    TEXT NOT NULL,                 -- { enabled, start, end, tz }
  country_json  TEXT NOT NULL,                 -- CountryConfig
  updated_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  BLOB PRIMARY KEY,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE callers (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,             -- given by the owner, never by the model
  device_hash       BLOB,                      -- HMAC(DEVICE_SALT, deviceId), nullable
  phone_hash        BLOB,                      -- HMAC(PHONE_SALT, E.164), nullable
  rule              TEXT NOT NULL CHECK (rule IN ('answer','ignore','haunt','not_now','never')),
  snooze_until      INTEGER,                   -- null with rule not_now = until cleared
  personal_greeting TEXT,                      -- owner text, <= 200 chars
  haunt_enabled     INTEGER,                   -- null = follow settings
  created_at        INTEGER NOT NULL,
  last_seen_at      INTEGER
);
CREATE INDEX callers_device ON callers(device_hash);
CREATE INDEX callers_phone  ON callers(phone_hash);

CREATE TABLE calls (                           -- the message row
  id                TEXT PRIMARY KEY,
  token_hash        BLOB UNIQUE,               -- SHA-256 of the call token. NULL once the call is over.
  created_at        INTEGER NOT NULL,
  last_activity_at  INTEGER NOT NULL,
  ended_at          INTEGER,
  status            TEXT NOT NULL CHECK (status IN ('live','classifying','done')),
  source            TEXT NOT NULL CHECK (source IN ('call','check_message')),
  page              TEXT NOT NULL,             -- PageId
  caller_lang       TEXT NOT NULL CHECK (caller_lang IN ('en','ru','tg')),
  state_json        TEXT NOT NULL,             -- CallState, no transcript
  ctx_json          TEXT NOT NULL,             -- snapshot taken at start (D4)
  meta_json         TEXT NOT NULL,             -- CallMeta: haveName, haveReason, lastHauntMove
  version           INTEGER NOT NULL,
  busy_until        INTEGER NOT NULL DEFAULT 0,
  pending_cmd       TEXT CHECK (pending_cmd IN ('haunt','stop')),
  dialogue_json     TEXT NOT NULL,             -- scrubbed caller text and machine SpeakSpecs
  flags_json        TEXT NOT NULL DEFAULT '[]',
  phone_e164        TEXT,                      -- confirmed number, for the Call back button
  phone_status      TEXT NOT NULL DEFAULT 'withheld' CHECK (phone_status IN ('confirmed','refused','withheld')),
  phone_hash        BLOB,                      -- HMAC of phone_e164, for naming and repeat counts
  device_hash       BLOB,
  caller_id         TEXT REFERENCES callers(id) ON DELETE SET NULL,
  kind              TEXT CHECK (kind IN ('REAL','SALES','SCAM','UNCLASSIFIED')),
  confidence        REAL,
  urgent            INTEGER NOT NULL DEFAULT 0,
  brief_json        TEXT,
  haunted           INTEGER NOT NULL DEFAULT 0,
  haunt_started_at  INTEGER,
  haunt_ms          INTEGER,
  model_calls       INTEGER NOT NULL DEFAULT 0,
  haunt_model_calls INTEGER NOT NULL DEFAULT 0,
  audio_bytes       INTEGER NOT NULL DEFAULT 0,  -- counter only, the bytes are never kept
  end_reason        TEXT,                        -- core EndReason, or 'budget_spent' / 'transcribe_failed' set by the Worker
  notify_after      INTEGER,                     -- snoozed callers: hidden until then
  read              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX calls_created ON calls(created_at DESC, id);
CREATE INDEX calls_status  ON calls(status, last_activity_at);
CREATE INDEX calls_device  ON calls(device_hash, kind);
CREATE INDEX calls_phone   ON calls(phone_hash);
CREATE INDEX calls_caller  ON calls(caller_id);

CREATE TABLE rate_limit (
  bucket       TEXT NOT NULL,
  key_hash     BLOB NOT NULL,                    -- HMAC(IP_SALT, ip)
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (bucket, key_hash, window_start)
);

CREATE TABLE usage_daily (
  day       TEXT PRIMARY KEY,                    -- YYYY-MM-DD, UTC
  neurons   REAL NOT NULL DEFAULT 0,
  quota_hit INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE greeting_clip (                     -- the one audio exception (O-1)
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  mime       TEXT NOT NULL,
  bytes      BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
