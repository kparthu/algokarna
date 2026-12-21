-- K.A.R.N.A. clean-room schema (v2). Everything is new; no legacy tables are reused.
-- Timestamps are timestamptz. Prices are numeric. JSONB is used for tagged payloads.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_secret boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id bigserial PRIMARY KEY,
  username text NOT NULL UNIQUE,
  display_name text,
  role text NOT NULL DEFAULT 'operator',
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  csrf_hash text NOT NULL,
  auth_method text NOT NULL DEFAULT 'daily_code',
  ip_address text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz
);
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS broker_credentials (
  id bigserial PRIMARY KEY,
  client_id text NOT NULL UNIQUE,
  api_key_encrypted text NOT NULL,
  pin_encrypted text,
  totp_secret_encrypted text,
  key_version text NOT NULL DEFAULT 'v1',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS broker_sessions (
  id bigserial PRIMARY KEY,
  client_id text NOT NULL,
  jwt_encrypted text,
  feed_token_encrypted text,
  refresh_token_encrypted text,
  status text NOT NULL DEFAULT 'disconnected',
  error text,
  expires_at timestamptz,
  last_connected_at timestamptz,
  last_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_broker_sessions_client ON broker_sessions(client_id, created_at DESC);

CREATE TABLE IF NOT EXISTS instruments (
  id bigserial PRIMARY KEY,
  instrument_token bigint NOT NULL UNIQUE,
  exchange text NOT NULL,
  segment text NOT NULL,
  symbol text NOT NULL,
  name text,
  instrument_type text NOT NULL,
  expiry date,
  strike numeric(18,4),
  option_type text,
  lot_size integer,
  tick_size numeric(10,4),
  is_active boolean NOT NULL DEFAULT true,
  raw jsonb,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_instruments_type_expiry ON instruments(instrument_type, expiry);
CREATE INDEX IF NOT EXISTS ix_instruments_expiry_strike ON instruments(expiry, strike);

CREATE TABLE IF NOT EXISTS expiries (
  id bigserial PRIMARY KEY,
  underlying text NOT NULL DEFAULT 'NIFTY',
  expiry date NOT NULL,
  is_current boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (underlying, expiry)
);

CREATE TABLE IF NOT EXISTS ticks (
  id bigserial PRIMARY KEY,
  instrument_token bigint NOT NULL,
  symbol text,
  exchange text,
  expiry date,
  strike numeric(18,4),
  option_type text,
  ltp numeric(18,4) NOT NULL,
  bid numeric(18,4),
  ask numeric(18,4),
  volume bigint,
  open_interest bigint,
  exchange_timestamp timestamptz,
  received_timestamp timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'angel_one_ws',
  quality_status text NOT NULL DEFAULT 'FRESH',
  raw jsonb
);
CREATE INDEX IF NOT EXISTS ix_ticks_token_ts ON ticks(instrument_token, exchange_timestamp DESC);

CREATE TABLE IF NOT EXISTS candles (
  id bigserial PRIMARY KEY,
  instrument_token bigint NOT NULL REFERENCES instruments(instrument_token) ON DELETE CASCADE,
  interval text NOT NULL,
  ts timestamptz NOT NULL,
  open numeric(18,4) NOT NULL,
  high numeric(18,4) NOT NULL,
  low numeric(18,4) NOT NULL,
  close numeric(18,4) NOT NULL,
  volume bigint NOT NULL DEFAULT 0,
  open_interest bigint,
  source text NOT NULL,
  is_complete boolean NOT NULL DEFAULT true,
  quality_status text NOT NULL DEFAULT 'VALID',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (instrument_token, interval, ts)
);
CREATE INDEX IF NOT EXISTS ix_candles_lookup ON candles(instrument_token, interval, ts DESC);

CREATE TABLE IF NOT EXISTS option_chain_snapshots (
  id bigserial PRIMARY KEY,
  underlying text NOT NULL DEFAULT 'NIFTY',
  expiry date NOT NULL,
  ts timestamptz NOT NULL DEFAULT now(),
  spot numeric(18,4),
  atm_strike numeric(18,4),
  pcr numeric(12,4),
  volume_pcr numeric(12,4),
  total_ce_oi bigint,
  total_pe_oi bigint,
  total_ce_volume bigint,
  total_pe_volume bigint,
  payload jsonb,
  source text NOT NULL DEFAULT 'angel_one_quote'
);
CREATE INDEX IF NOT EXISTS ix_option_chain_lookup ON option_chain_snapshots(underlying, expiry, ts DESC);

CREATE TABLE IF NOT EXISTS indicator_snapshots (
  id bigserial PRIMARY KEY,
  instrument_token bigint NOT NULL,
  interval text NOT NULL,
  ts timestamptz NOT NULL,
  name text NOT NULL,
  value numeric(20,6),
  quality_status text NOT NULL DEFAULT 'CALCULATED',
  params jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (instrument_token, interval, ts, name)
);

CREATE TABLE IF NOT EXISTS market_regimes (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  interval text NOT NULL,
  underlying text NOT NULL DEFAULT 'NIFTY',
  direction text NOT NULL,
  regime text NOT NULL,
  score numeric(12,4),
  volatility text,
  indicators jsonb,
  reasons jsonb,
  quality_status text NOT NULL DEFAULT 'CALCULATED'
);

CREATE TABLE IF NOT EXISTS signals (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  underlying text NOT NULL DEFAULT 'NIFTY',
  expiry date,
  market_direction text,
  ce_condition text,
  pe_condition text,
  regime text,
  entry_eligibility text,
  final_decision text,
  confidence numeric(8,2),
  reasons jsonb,
  input_snapshot jsonb,
  quality_status text NOT NULL DEFAULT 'CALCULATED'
);
CREATE INDEX IF NOT EXISTS ix_signals_ts ON signals(ts DESC);

CREATE TABLE IF NOT EXISTS trade_decisions (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  decision text NOT NULL,
  option_type text,
  instrument_token bigint,
  symbol text,
  expiry date,
  strike numeric(18,4),
  entry_price numeric(18,4),
  stop_loss numeric(18,4),
  target numeric(18,4),
  trailing_stop numeric(18,4),
  quantity integer,
  lots integer,
  max_risk numeric(18,2),
  estimated_charges numeric(18,2),
  confidence numeric(8,2),
  status text NOT NULL DEFAULT 'proposed',
  mode text NOT NULL DEFAULT 'paper',
  reasons jsonb,
  invalidations jsonb,
  signal_id bigint REFERENCES signals(id) ON DELETE SET NULL,
  data_quality jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_decisions_ts ON trade_decisions(ts DESC);

CREATE TABLE IF NOT EXISTS orders (
  id bigserial PRIMARY KEY,
  decision_id bigint REFERENCES trade_decisions(id) ON DELETE SET NULL,
  mode text NOT NULL CHECK (mode IN ('paper','live')),
  client_order_id text UNIQUE,
  broker_order_id text UNIQUE,
  instrument_token bigint,
  symbol text NOT NULL,
  option_type text,
  side text NOT NULL CHECK (side IN ('BUY','SELL')),
  order_type text NOT NULL DEFAULT 'MARKET',
  quantity integer NOT NULL CHECK (quantity > 0),
  lot_size integer,
  limit_price numeric(18,4),
  trigger_price numeric(18,4),
  filled_price numeric(18,4),
  status text NOT NULL DEFAULT 'NEW',
  rejection_reason text,
  charges numeric(18,2),
  request jsonb,
  response jsonb,
  placed_at timestamptz NOT NULL DEFAULT now(),
  filled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS positions (
  id bigserial PRIMARY KEY,
  decision_id bigint REFERENCES trade_decisions(id) ON DELETE SET NULL,
  mode text NOT NULL CHECK (mode IN ('paper','live')),
  instrument_token bigint,
  symbol text NOT NULL,
  option_type text,
  expiry date,
  strike numeric(18,4),
  lot_size integer,
  quantity integer NOT NULL,
  entry_price numeric(18,4) NOT NULL,
  current_price numeric(18,4),
  stop_loss numeric(18,4),
  target numeric(18,4),
  trailing_stop numeric(18,4),
  trail_activation numeric(18,4),
  highest_price numeric(18,4),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  exit_price numeric(18,4),
  gross_pnl numeric(18,2),
  charges numeric(18,2),
  net_pnl numeric(18,2),
  exit_reason text,
  entry_reason text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE INDEX IF NOT EXISTS ix_positions_status ON positions(status, mode);

CREATE TABLE IF NOT EXISTS trade_executions (
  id bigserial PRIMARY KEY,
  order_id bigint REFERENCES orders(id) ON DELETE CASCADE,
  position_id bigint REFERENCES positions(id) ON DELETE SET NULL,
  mode text NOT NULL,
  execution_type text NOT NULL,
  price numeric(18,4) NOT NULL,
  quantity integer NOT NULL,
  charges numeric(18,2) NOT NULL DEFAULT 0,
  executed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trade_journal (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL CHECK (mode IN ('paper','live')),
  position_id bigint REFERENCES positions(id) ON DELETE SET NULL,
  decision_id bigint REFERENCES trade_decisions(id) ON DELETE SET NULL,
  symbol text NOT NULL,
  option_type text,
  quantity integer NOT NULL,
  entry_price numeric(18,4) NOT NULL,
  exit_price numeric(18,4) NOT NULL,
  high numeric(18,4),
  gross_pnl numeric(18,2),
  charges numeric(18,2),
  brokerage numeric(18,2),
  statutory_charges numeric(18,2),
  gst numeric(18,2),
  charge_breakdown jsonb,
  charge_version text,
  net_pnl numeric(18,2),
  outcome text,
  entry_reason text,
  exit_reason text,
  entry_time timestamptz,
  exit_time timestamptz,
  features jsonb,
  tags jsonb
);
CREATE INDEX IF NOT EXISTS ix_journal_ts ON trade_journal(ts DESC, mode);

CREATE TABLE IF NOT EXISTS risk_limits (
  id bigserial PRIMARY KEY,
  profile text NOT NULL UNIQUE,
  max_capital_per_trade_pct numeric(6,3) NOT NULL DEFAULT 100,
  max_daily_loss_pct numeric(6,3) NOT NULL DEFAULT 10,
  max_trades_per_day integer NOT NULL DEFAULT 1,
  max_consecutive_losses integer NOT NULL DEFAULT 2,
  stop_loss_pct numeric(6,3) NOT NULL DEFAULT 20,
  target_pct numeric(6,3) NOT NULL DEFAULT 40,
  trailing_stop_pct numeric(6,3) NOT NULL DEFAULT 15,
  trail_activation_pct numeric(6,3) NOT NULL DEFAULT 20,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS risk_state (
  id bigserial PRIMARY KEY,
  day date NOT NULL,
  mode text NOT NULL DEFAULT 'paper',
  trades_opened integer NOT NULL DEFAULT 0,
  consecutive_losses integer NOT NULL DEFAULT 0,
  realised_pnl numeric(18,2) NOT NULL DEFAULT 0,
  equity numeric(18,2) NOT NULL DEFAULT 0,
  halted boolean NOT NULL DEFAULT false,
  halt_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (day, mode)
);

CREATE TABLE IF NOT EXISTS daily_performance (
  id bigserial PRIMARY KEY,
  day date NOT NULL,
  mode text NOT NULL,
  gross_pnl numeric(18,2) NOT NULL DEFAULT 0,
  charges numeric(18,2) NOT NULL DEFAULT 0,
  net_pnl numeric(18,2) NOT NULL DEFAULT 0,
  trades integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  losses integer NOT NULL DEFAULT 0,
  balance_end numeric(18,2),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (day, mode)
);

CREATE TABLE IF NOT EXISTS ai_analyses (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  model text,
  prompt_summary text,
  output text NOT NULL,
  grounded_on jsonb,
  agreement text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS training_runs (
  id bigserial PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending',
  model_name text NOT NULL DEFAULT 'paper-outcome-logistic',
  feature_schema_version text,
  dataset_start date,
  dataset_end date,
  sample_count integer,
  feature_count integer,
  train_count integer,
  validation_count integer,
  test_count integer,
  metrics jsonb,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS model_versions (
  id bigserial PRIMARY KEY,
  training_run_id bigint REFERENCES training_runs(id) ON DELETE SET NULL,
  model_name text NOT NULL DEFAULT 'paper-outcome-logistic',
  version text NOT NULL,
  status text NOT NULL DEFAULT 'shadow',
  coefficients jsonb,
  intercept numeric,
  feature_names jsonb,
  metrics jsonb,
  promoted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (model_name, version)
);

CREATE TABLE IF NOT EXISTS training_datasets (
  id bigserial PRIMARY KEY,
  training_run_id bigint REFERENCES training_runs(id) ON DELETE CASCADE,
  position_id bigint REFERENCES positions(id) ON DELETE SET NULL,
  split text NOT NULL CHECK (split IN ('train','validation','test')),
  label integer NOT NULL CHECK (label IN (0,1)),
  net_pnl numeric(18,2) NOT NULL,
  features jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backtest_runs (
  id bigserial PRIMARY KEY,
  strategy_key text NOT NULL,
  timeframe text NOT NULL,
  instrument_token bigint,
  start_date date,
  end_date date,
  capital numeric(18,2),
  stop_loss_pct numeric(8,3),
  target_pct numeric(8,3),
  status text NOT NULL DEFAULT 'completed',
  metrics jsonb,
  config jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backtest_trades (
  id bigserial PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES backtest_runs(id) ON DELETE CASCADE,
  entry_ts timestamptz NOT NULL,
  exit_ts timestamptz NOT NULL,
  quantity integer NOT NULL,
  entry_price numeric(18,4) NOT NULL,
  exit_price numeric(18,4) NOT NULL,
  gross_pnl numeric(18,2),
  charges numeric(18,2),
  net_pnl numeric(18,2),
  exit_reason text
);

CREATE TABLE IF NOT EXISTS system_events (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  level text NOT NULL DEFAULT 'info',
  category text NOT NULL,
  message text NOT NULL,
  detail jsonb
);
CREATE INDEX IF NOT EXISTS ix_events_ts ON system_events(ts DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  actor text,
  action text NOT NULL,
  entity text,
  entity_id text,
  detail jsonb
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit_logs(ts DESC);
