-- Keeper state. Token balances are TEXT (whole numbers of the smallest
-- unit), USDC amounts are INTEGER micro-units (1 USDC = 1000000), timestamps
-- are milliseconds. Addresses are Solana public keys in base58, stored exactly
-- as they are: base58 is case-sensitive, so nothing may fold their case.
--
-- This schema is for a fresh database. A file made by an earlier version of
-- the keeper (for Hyperliquid, or part of the way through the move to Orderly
-- and Solana) has other columns and is refused at start (see openDb).

CREATE TABLE IF NOT EXISTS meta_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- A holder's balance each time a scan found it changed: the slot the scan was
-- read at and that slot's time. Holding age is worked out from these rows.
CREATE TABLE IF NOT EXISTS balance_checkpoints (
  address TEXT    NOT NULL,
  slot    INTEGER NOT NULL,
  ts      INTEGER NOT NULL,
  balance TEXT    NOT NULL,
  PRIMARY KEY (address, slot)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS holders (
  address      TEXT PRIMARY KEY,
  balance      TEXT    NOT NULL,
  updated_slot INTEGER NOT NULL
) WITHOUT ROWID;

-- A wallet the keeper has reason to look at: it holds a tier, or it is on the
-- dry-run watch list. The account figures are those of its cross account at
-- the venue. After a read of the account they are exact; between reads every
-- scan of the venue's positions brings them up to date as an estimate, which
-- only ever decides how soon the account is read again.
CREATE TABLE IF NOT EXISTS wallets (
  address            TEXT PRIMARY KEY,
  watched            INTEGER NOT NULL DEFAULT 0,  -- 1 while cover applies: only these accounts are read one by one
  has_account        INTEGER,                     -- whether it has a trading account under our broker; null until looked at
  checked_at         INTEGER,                     -- when the figures below were last brought up to date
  read_at            INTEGER,                     -- the last read of the account itself
  exact              INTEGER NOT NULL DEFAULT 0,  -- 1 when the figures are from a read, 0 when they are a scan's estimate
  av                 INTEGER,                     -- value that counts towards margin, micro USD
  mm                 INTEGER,                     -- maintenance margin
  im                 INTEGER,                     -- initial margin its positions require
  ntl                INTEGER,                     -- notional
  ratio              REAL,
  buffer             REAL,
  restorable         REAL,                        -- the most room a top-up could restore, as a fraction of notional
  cross_positions    INTEGER NOT NULL DEFAULT 0,
  isolated_positions INTEGER NOT NULL DEFAULT 0,
  suspended_until    INTEGER,
  reason_code        TEXT
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS wallets_watched ON wallets (address) WHERE watched = 1;

-- Every open position on the terminal as the last scan saw it, of holders and
-- of everyone else. The sighting columns (first seen, times seen, last grown)
-- are what the rescue rules go by.
CREATE TABLE IF NOT EXISTS positions (
  address          TEXT    NOT NULL,
  symbol           TEXT    NOT NULL,            -- the venue's name for the market, e.g. PERP_BTC_USDC
  qty              REAL    NOT NULL,            -- signed size in the coin: positive long, negative short
  entry_px         REAL,
  mark_px          REAL    NOT NULL,
  margin_mode      TEXT    NOT NULL CHECK (margin_mode IN ('cross', 'isolated')),
  leverage         REAL    NOT NULL,            -- the trader's leverage setting
  liq_px           REAL,                        -- the venue's own estimate
  notional         INTEGER NOT NULL,            -- micro USD at the mark
  imr              REAL,                        -- the initial and maintenance margin rates the keeper works out for
  mmr              REAL,                        -- it; null while the market's rules are not known
  opened_ts        INTEGER,                     -- when the venue says it was opened
  first_seen_ts    INTEGER NOT NULL,
  seen_count       INTEGER NOT NULL,
  last_increase_ts INTEGER NOT NULL,
  updated_ts       INTEGER NOT NULL,
  PRIMARY KEY (address, symbol)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS positions_by_size ON positions (notional);

-- What the keeper saw of a position each time it changed: its size, entry
-- price, margin mode or leverage setting, and a row of size 0 once it was
-- gone. A liquidation is read from the venue some seconds after it happened,
-- when the position has already shrunk or vanished; it is priced from the
-- last row here at or before its own time.
CREATE TABLE IF NOT EXISTS position_looks (
  id          INTEGER PRIMARY KEY,
  address     TEXT    NOT NULL,
  symbol      TEXT    NOT NULL,
  ts          INTEGER NOT NULL,
  qty         REAL    NOT NULL,
  entry_px    REAL,
  margin_mode TEXT    NOT NULL,
  leverage    REAL    NOT NULL
);

CREATE INDEX IF NOT EXISTS position_looks_by_position ON position_looks (address, symbol, ts);
CREATE INDEX IF NOT EXISTS position_looks_by_time ON position_looks (ts);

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
  send_id     INTEGER,
  -- The leverage setting of each cross position when the rescue was decided, as
  -- JSON by market. A higher setting afterwards frees the top-up, and ends cover.
  leverage    TEXT
);

CREATE INDEX IF NOT EXISTS rescues_by_address ON rescues (address, ts);
CREATE INDEX IF NOT EXISTS rescues_by_status ON rescues (status, id);

-- One payment out of the payout wallet. A rescue pays USDC into the holder's
-- own account at the venue; a refund pays USDC to the holder's own wallet.
--
-- A row has ONE signature for life. It is written, with the signed bytes,
-- before anything is broadcast, so after a crash the very same bytes can be
-- sent again and can still only land once. A row with no signature never left
-- this process. A transaction that expired is 'rejected'; trying again is a
-- new row with a new signature.
CREATE TABLE IF NOT EXISTS sends (
  id                   INTEGER PRIMARY KEY,
  kind                 TEXT    NOT NULL CHECK (kind IN ('rescue', 'refund')),
  ref_id               INTEGER NOT NULL,
  destination          TEXT    NOT NULL,            -- the holder's wallet
  account_id           TEXT,                        -- rescue: the holder's account at the venue
  amount               INTEGER NOT NULL CHECK (amount > 0),
  status               TEXT    NOT NULL CHECK (status IN ('intent', 'submitted', 'confirmed', 'rejected', 'unknown', 'dry')),
  ts_created           INTEGER NOT NULL,
  ts_confirmed         INTEGER,
  sig                  TEXT    UNIQUE,              -- the transaction's signature; null until signed
  raw                  TEXT,                        -- the signed bytes, base64
  last_valid_height    INTEGER,                     -- past this block height it can never land
  deposit_nonce        TEXT,                        -- rescue: the venue vault's nonce for this deposit, once read
  credited_at          INTEGER,                     -- rescue: when the venue credited that deposit
  error                TEXT
);

-- One transfer in flight per destination, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS sends_one_open_per_destination
  ON sends (destination) WHERE status IN ('intent', 'submitted', 'unknown');
CREATE INDEX IF NOT EXISTS sends_by_destination ON sends (destination, ts_created);
CREATE INDEX IF NOT EXISTS sends_by_created ON sends (ts_created);
-- Rescues that landed and that the venue has not credited yet. Always a handful.
CREATE INDEX IF NOT EXISTS sends_awaiting_credit
  ON sends (destination) WHERE kind = 'rescue' AND status = 'confirmed' AND credited_at IS NULL;

-- One row per liquidation the venue reports for a wallet of ours, eligible
-- for a refund or not. A partial liquidation is a row of its own.
CREATE TABLE IF NOT EXISTS liquidations (
  id            INTEGER PRIMARY KEY,
  address       TEXT    NOT NULL,
  venue_key     TEXT    NOT NULL UNIQUE,   -- the venue's own id for the liquidation
  ts            INTEGER NOT NULL,
  symbol        TEXT    NOT NULL,
  coin          TEXT,
  margin_mode   TEXT,                      -- null when the keeper never saw the position
  qty           REAL    NOT NULL,          -- size taken away, unsigned
  mark_px       REAL    NOT NULL,          -- the mark price it was taken at
  entry_px      REAL,                      -- the average entry price the loss was measured from
  fee           INTEGER NOT NULL DEFAULT 0, -- the liquidation fee counted in the loss, micro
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

-- Rescue money already taken off a refund. A top-up the pool sent is part of
-- what the holder then lost, so it is subtracted from the refund; each row
-- says how much of one rescue transfer was used against one liquidation, so
-- the same dollars are never subtracted twice.
CREATE TABLE IF NOT EXISTS refund_offsets (
  id             INTEGER PRIMARY KEY,
  send_id        INTEGER NOT NULL,
  liquidation_id INTEGER NOT NULL,
  address        TEXT    NOT NULL,
  amount         INTEGER NOT NULL CHECK (amount > 0),
  ts             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS refund_offsets_by_send ON refund_offsets (send_id);
CREATE INDEX IF NOT EXISTS refund_offsets_by_liquidation ON refund_offsets (liquidation_id);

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

-- The token and the fees waiting to be collected, sampled now and then.
CREATE TABLE IF NOT EXISTS fee_snapshots (
  ts            INTEGER PRIMARY KEY,
  unclaimed_sol REAL,              -- creator fees not collected yet, in SOL
  sol_usd       REAL,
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

-- ---------------------------------------------------------------------------
-- Fee collection. One row per batch of trading fees on its way from the
-- token's pool to the payout wallet: claimed from the pool as SOL, swapped
-- for USDC, and (only if the swaps do not deliver there themselves) forwarded.
-- Amounts are exact and belong to the batch: the collector never moves
-- "whatever the wallet holds". SOL is in lamports, USDC in micro.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fee_batches (
  id               INTEGER PRIMARY KEY,
  status           TEXT    NOT NULL CHECK (status IN ('active', 'stuck', 'done', 'empty')),
  stage            TEXT    NOT NULL CHECK (stage IN ('claim', 'swap', 'forward', 'done')),
  error            TEXT,
  ts_created       INTEGER NOT NULL,
  ts_updated       INTEGER NOT NULL,
  ts_stage         INTEGER NOT NULL,
  claimed_lamports TEXT,              -- SOL the claim paid, in lamports
  usdc_micro       INTEGER            -- USDC that reached the payout wallet
);
CREATE INDEX IF NOT EXISTS fee_batches_by_status ON fee_batches (status, id);

-- Every transaction signed for a batch, kept with its bytes so the identical
-- one can be sent again after a crash. A transaction is named by its signature
-- and can land only up to its last valid block height.
CREATE TABLE IF NOT EXISTS fee_txs (
  id                INTEGER PRIMARY KEY,
  batch_id          INTEGER NOT NULL REFERENCES fee_batches (id),
  step              TEXT    NOT NULL,
  sig               TEXT    NOT NULL UNIQUE,
  raw               TEXT    NOT NULL,
  last_valid_height INTEGER NOT NULL,
  status            TEXT    NOT NULL CHECK (status IN ('signed', 'sent', 'landed', 'failed', 'expired')),
  spent_lamports    TEXT,             -- SOL it cost the collector wallet: its fee, and for a swap the SOL swapped
  ts_created        INTEGER NOT NULL,
  ts_broadcast      INTEGER,
  ts_updated        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fee_txs_by_batch ON fee_txs (batch_id, step, id);

-- One swap of SOL for USDC. Written together with its signed transaction,
-- before anything is sent.
CREATE TABLE IF NOT EXISTS fee_swaps (
  id             INTEGER PRIMARY KEY,
  batch_id       INTEGER NOT NULL REFERENCES fee_batches (id),
  seq            INTEGER NOT NULL,
  route          TEXT    NOT NULL,         -- how the exchange routed it, for a person
  lamports       TEXT    NOT NULL,         -- SOL the swap carries
  expected_micro INTEGER NOT NULL,         -- USDC the exchange expected to deliver
  minimum_micro  INTEGER NOT NULL,         -- the least its order may deliver
  floor_micro    INTEGER NOT NULL,         -- the least the collector accepts: the venue's SOL price less the allowed slippage
  status         TEXT    NOT NULL CHECK (status IN ('open', 'filled', 'void')),
  out_micro      INTEGER NOT NULL DEFAULT 0, -- USDC the finalized transaction delivered
  sig            TEXT    NOT NULL,         -- the swap's transaction
  note           TEXT,
  ts_created     INTEGER NOT NULL,
  ts_updated     INTEGER NOT NULL,
  UNIQUE (batch_id, seq)
);
CREATE INDEX IF NOT EXISTS fee_swaps_by_batch ON fee_swaps (batch_id, seq);

-- A name a wallet picked for itself. The wallet signed for it; the keeper
-- checked the signature and that nobody else has the name. Names are compared
-- without regard to capitals: `name_key` is the name in lower case.
CREATE TABLE IF NOT EXISTS profiles (
  address    TEXT PRIMARY KEY,
  username   TEXT    NOT NULL,
  name_key   TEXT    NOT NULL UNIQUE,
  bio        TEXT    NOT NULL DEFAULT '',
  x          TEXT    NOT NULL DEFAULT '',
  signed_at  INTEGER NOT NULL,            -- the time in the signed message: a save is kept only when newer than this
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS profiles_by_created ON profiles (created_ts);

-- Every change in a position the scan saw, of anyone on the terminal: opened,
-- made larger, made smaller, closed. This is the net change between two looks
-- a few seconds apart, not the exchange's own fills, which are not public.
-- Rows are kept for good: this is the history the explorer shows.
CREATE TABLE IF NOT EXISTS trades (
  id          INTEGER PRIMARY KEY,
  address     TEXT    NOT NULL,
  symbol      TEXT    NOT NULL,
  ts          INTEGER NOT NULL,            -- when the keeper saw it
  kind        TEXT    NOT NULL,            -- open | increase | reduce | close
  side        TEXT    NOT NULL,            -- long | short: the side of the position that changed
  qty         REAL    NOT NULL,            -- how much it changed by, unsigned
  px          REAL    NOT NULL,            -- the price it is valued at
  px_exact    INTEGER NOT NULL,            -- 1: worked out from the average entry price; 0: the mark at the look
  qty_after   REAL    NOT NULL,            -- the position's size afterwards, unsigned; 0 once closed
  pnl         REAL,                        -- on the part closed, before fees and funding; null for an open or increase
  leverage    REAL,
  margin_mode TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS trades_by_address ON trades (address, id);
CREATE INDEX IF NOT EXISTS trades_by_ts ON trades (ts);
