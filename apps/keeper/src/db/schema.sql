-- Parry keeper state. Token balances are TEXT (uint256 in smallest units),
-- USDC amounts are INTEGER micro-units (1 USDC = 1000000), addresses are
-- lowercase, timestamps are milliseconds.

CREATE TABLE IF NOT EXISTS meta_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS balance_checkpoints (
  address   TEXT    NOT NULL,
  block     INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  ts        INTEGER NOT NULL,
  balance   TEXT    NOT NULL,
  PRIMARY KEY (address, block, log_index)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS holders (
  address       TEXT PRIMARY KEY,
  balance       TEXT    NOT NULL,
  updated_block INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS wallets (
  address            TEXT PRIMARY KEY,
  hl_exists          INTEGER,
  account_mode       TEXT,
  mode_checked_at    INTEGER,
  class              TEXT    NOT NULL DEFAULT 'C0',
  next_poll_at       INTEGER NOT NULL DEFAULT 0,
  last_poll_at       INTEGER,
  av                 INTEGER,
  mm                 INTEGER,
  ntl                INTEGER,
  isolated_margin    INTEGER,
  ratio              REAL,
  buffer             REAL,
  cross_positions    INTEGER NOT NULL DEFAULT 0,
  isolated_positions INTEGER NOT NULL DEFAULT 0,
  mids_ref_json      TEXT,
  ledger_cursor_ms   INTEGER,
  suspended_until    INTEGER,
  reason_code        TEXT
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS wallets_due ON wallets (next_poll_at) WHERE class != 'C0';

CREATE TABLE IF NOT EXISTS positions (
  address          TEXT    NOT NULL,
  coin             TEXT    NOT NULL,
  szi              REAL    NOT NULL,
  entry_px         REAL,
  lev_type         TEXT    NOT NULL,
  leverage         REAL,
  liq_px           REAL,
  position_value   INTEGER NOT NULL,
  first_seen_ts    INTEGER NOT NULL,
  seen_count       INTEGER NOT NULL,
  last_increase_ts INTEGER NOT NULL,
  updated_ts       INTEGER NOT NULL,
  PRIMARY KEY (address, coin)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rescues (
  id          INTEGER PRIMARY KEY,
  address     TEXT    NOT NULL,
  ts          INTEGER NOT NULL,
  tier        TEXT,
  coin        TEXT,
  av          INTEGER NOT NULL,
  mm          INTEGER NOT NULL,
  ntl         INTEGER NOT NULL,
  ratio       REAL    NOT NULL,
  buffer      REAL    NOT NULL,
  wanted      INTEGER NOT NULL,
  granted     INTEGER NOT NULL,
  cap_reason  TEXT    NOT NULL DEFAULT 'none',
  status      TEXT    NOT NULL CHECK (status IN ('sent', 'pending', 'would-send', 'skipped', 'failed')),
  skip_reason TEXT,
  send_id     INTEGER
);

CREATE INDEX IF NOT EXISTS rescues_by_address ON rescues (address, ts);
CREATE INDEX IF NOT EXISTS rescues_by_status ON rescues (status, id);

CREATE TABLE IF NOT EXISTS sends (
  id           INTEGER PRIMARY KEY,
  kind         TEXT    NOT NULL CHECK (kind IN ('rescue', 'refund')),
  ref_id       INTEGER NOT NULL,
  destination  TEXT    NOT NULL,
  amount       INTEGER NOT NULL CHECK (amount > 0),
  nonce        INTEGER NOT NULL UNIQUE,
  status       TEXT    NOT NULL CHECK (status IN ('intent', 'submitted', 'confirmed', 'rejected', 'unknown', 'dry')),
  ts_created   INTEGER NOT NULL,
  ts_confirmed INTEGER,
  hl_hash      TEXT,
  error        TEXT
);

-- One transfer in flight per destination, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS sends_one_open_per_destination
  ON sends (destination) WHERE status IN ('intent', 'submitted', 'unknown');
CREATE INDEX IF NOT EXISTS sends_by_destination ON sends (destination, ts_created);
CREATE INDEX IF NOT EXISTS sends_by_created ON sends (ts_created);

CREATE TABLE IF NOT EXISTS liquidations (
  id            INTEGER PRIMARY KEY,
  address       TEXT    NOT NULL,
  hl_hash       TEXT    NOT NULL UNIQUE,
  ts            INTEGER NOT NULL,
  lev_type      TEXT    NOT NULL,
  coin          TEXT,
  loss          INTEGER NOT NULL,
  tier_at_event TEXT,
  eligible      INTEGER NOT NULL,
  reason_code   TEXT    NOT NULL,
  queue_id      INTEGER
);

CREATE INDEX IF NOT EXISTS liquidations_by_address ON liquidations (address, ts);

CREATE TABLE IF NOT EXISTS refund_queue (
  id           INTEGER PRIMARY KEY,
  seq          INTEGER NOT NULL UNIQUE,
  address      TEXT    NOT NULL,
  tier         TEXT,
  coin         TEXT,
  loss         INTEGER NOT NULL,
  owed         INTEGER NOT NULL,
  paid         INTEGER NOT NULL DEFAULT 0,
  status       TEXT    NOT NULL CHECK (status IN ('open', 'paused', 'paid', 'expired', 'void')),
  paused_since INTEGER,
  ts           INTEGER NOT NULL,
  CHECK (paid >= 0 AND paid <= owed)
);

CREATE INDEX IF NOT EXISTS refund_queue_by_address ON refund_queue (address, ts);
CREATE INDEX IF NOT EXISTS refund_queue_by_status ON refund_queue (status, seq);

-- Append-only. A pool's balance is SUM(delta) over its rows.
CREATE TABLE IF NOT EXISTS bucket_ledger (
  id     INTEGER PRIMARY KEY,
  ts     INTEGER NOT NULL,
  bucket TEXT    NOT NULL CHECK (bucket IN ('protection', 'refund')),
  delta  INTEGER NOT NULL,
  reason TEXT    NOT NULL CHECK (reason IN ('deposit', 'rescue', 'refund', 'adjust')),
  ref    TEXT    NOT NULL,
  UNIQUE (bucket, reason, ref)
);

CREATE INDEX IF NOT EXISTS bucket_ledger_by_ts ON bucket_ledger (ts);

CREATE TRIGGER IF NOT EXISTS bucket_ledger_no_update BEFORE UPDATE ON bucket_ledger
BEGIN
  SELECT RAISE(ABORT, 'bucket_ledger is append-only');
END;

CREATE TRIGGER IF NOT EXISTS bucket_ledger_no_delete BEFORE DELETE ON bucket_ledger
BEGIN
  SELECT RAISE(ABORT, 'bucket_ledger is append-only');
END;

CREATE TABLE IF NOT EXISTS fee_snapshots (
  ts            INTEGER PRIMARY KEY,
  claimable_wei TEXT,
  hype_usd      REAL,
  token_usd     REAL,
  mcap_usd      REAL,
  holders       INTEGER
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY,
  ts      INTEGER NOT NULL,
  type    TEXT    NOT NULL CHECK (type IN ('rescue', 'refund', 'liquidation', 'deposit', 'pause', 'resume')),
  address TEXT,
  amount  INTEGER,
  coin    TEXT,
  note    TEXT
);

CREATE INDEX IF NOT EXISTS events_by_ts ON events (ts);
