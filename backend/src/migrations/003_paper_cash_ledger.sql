-- 003: persistent Paper cash ledger for deposits and withdrawals.
-- Closed-trade P&L is read from trade_journal; this table only stores cash moves.

CREATE TABLE IF NOT EXISTS paper_cash_ledger_entries (
  id bigserial PRIMARY KEY,
  entry_date date NOT NULL DEFAULT CURRENT_DATE,
  type text NOT NULL CHECK (type IN ('DEPOSIT', 'WITHDRAWAL')),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  description text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_paper_cash_ledger_date ON paper_cash_ledger_entries(entry_date, id);
