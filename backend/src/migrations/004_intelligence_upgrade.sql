-- K.A.R.N.A. intelligence & risk upgrade (incremental, non-destructive).
-- Existing rows are preserved. All new columns are nullable or have defaults.

-- 1. Risk limits: per-trade risk budget, dynamic trail config, exit config.
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS risk_per_trade_pct numeric(6,3) NOT NULL DEFAULT 6;
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS trailing_mode text NOT NULL DEFAULT 'fixed_pct';
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS trailing_vol_multiplier numeric(6,3) NOT NULL DEFAULT 2;
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS max_holding_minutes integer NOT NULL DEFAULT 90;
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS slippage_pct numeric(6,3) NOT NULL DEFAULT 0.25;
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS allow_reentry_after_stop boolean NOT NULL DEFAULT false;
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS eod_exit_time text NOT NULL DEFAULT '15:05';
ALTER TABLE risk_limits ADD COLUMN IF NOT EXISTS quality_min_score numeric(6,2) NOT NULL DEFAULT 55;

-- 2. Risk state: emergency lock source, re-entry block, marked-to-market fields.
ALTER TABLE risk_state ADD COLUMN IF NOT EXISTS lock_source text;
ALTER TABLE risk_state ADD COLUMN IF NOT EXISTS unrealised_pnl numeric(18,2) NOT NULL DEFAULT 0;
ALTER TABLE risk_state ADD COLUMN IF NOT EXISTS charges_today numeric(18,2) NOT NULL DEFAULT 0;
ALTER TABLE risk_state ADD COLUMN IF NOT EXISTS reentry_blocked boolean NOT NULL DEFAULT false;
ALTER TABLE risk_state ADD COLUMN IF NOT EXISTS last_exit_reason text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_risk_state_trades_nonneg'
  ) THEN
    ALTER TABLE risk_state ADD CONSTRAINT ck_risk_state_trades_nonneg CHECK (trades_opened >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_risk_limits_hard_ceiling'
  ) THEN
    ALTER TABLE risk_limits ADD CONSTRAINT ck_risk_limits_hard_ceiling CHECK (
      max_trades_per_day BETWEEN 1 AND 5
      AND max_daily_loss_pct BETWEEN 0.1 AND 20
      AND risk_per_trade_pct BETWEEN 0.1 AND 10
      AND stop_loss_pct BETWEEN 0.5 AND 50
      AND trailing_stop_pct BETWEEN 0.5 AND 30
    );
  END IF;
END $$;

-- 3. Positions: trailing engine, initial risk and entry charges kept separately.
ALTER TABLE positions ADD COLUMN IF NOT EXISTS trailing_mode text;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS initial_stop_loss numeric(18,4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS entry_charges numeric(18,2);

-- 4. Decisions: quality score, market condition, risk calculation snapshot.
ALTER TABLE trade_decisions ADD COLUMN IF NOT EXISTS quality_score jsonb;
ALTER TABLE trade_decisions ADD COLUMN IF NOT EXISTS market_condition jsonb;
ALTER TABLE trade_decisions ADD COLUMN IF NOT EXISTS risk_calculation jsonb;
ALTER TABLE trade_decisions ADD COLUMN IF NOT EXISTS trailing_mode text;

-- 5. Audit tables (append-only).
CREATE TABLE IF NOT EXISTS stop_modifications (
  id bigserial PRIMARY KEY,
  position_id bigint NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'paper',
  old_stop numeric(18,4),
  new_stop numeric(18,4) NOT NULL,
  highest_price numeric(18,4),
  engine text NOT NULL DEFAULT 'fixed_pct',
  reason text NOT NULL,
  metrics jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_stop_mod_position ON stop_modifications(position_id, created_at DESC);
-- Prevent repeated identical stop modifications for one position.
CREATE UNIQUE INDEX IF NOT EXISTS ux_stop_mod_unique_new_stop ON stop_modifications(position_id, new_stop);

CREATE TABLE IF NOT EXISTS risk_calculations (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL DEFAULT 'paper',
  decision_id bigint REFERENCES trade_decisions(id) ON DELETE SET NULL,
  allowed boolean NOT NULL,
  version text NOT NULL DEFAULT 'risk-v1',
  reasons jsonb,
  inputs jsonb,
  result jsonb
);
CREATE INDEX IF NOT EXISTS ix_risk_calc_ts ON risk_calculations(ts DESC);

CREATE TABLE IF NOT EXISTS config_versions (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  actor text,
  kind text NOT NULL,
  version text NOT NULL,
  config jsonb NOT NULL,
  reason text
);
CREATE INDEX IF NOT EXISTS ix_config_versions_kind ON config_versions(kind, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_versions (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  strategy_key text NOT NULL,
  version text NOT NULL,
  definition jsonb NOT NULL,
  UNIQUE (strategy_key, version)
);

CREATE TABLE IF NOT EXISTS performance_snapshots (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL DEFAULT 'paper',
  scope text NOT NULL DEFAULT 'all',
  metrics jsonb NOT NULL,
  weaknesses jsonb,
  actor text
);

-- 6. Database-level trading restriction: at most one open position per mode.
CREATE UNIQUE INDEX IF NOT EXISTS ux_positions_one_open_per_mode ON positions(mode) WHERE status = 'OPEN';

-- 7. Hard initial config: maximum one trade per day. The risk_limits table is the
--    hard cap; app_settings can only lower it. Align the legacy override with it.
UPDATE app_settings
   SET value = to_jsonb(1), updated_at = now()
 WHERE key = 'max_trades_per_day'
   AND (value #>> '{}')::int > 1;
