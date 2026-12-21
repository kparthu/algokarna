-- 002: store the full charge breakdown with every closed paper trade.
-- Old rows keep their charge_version. New rows record the charge table version
-- and each component, so reports never re-price an old trade.

ALTER TABLE trade_journal ADD COLUMN IF NOT EXISTS brokerage numeric(18,2);
ALTER TABLE trade_journal ADD COLUMN IF NOT EXISTS statutory_charges numeric(18,2);
ALTER TABLE trade_journal ADD COLUMN IF NOT EXISTS gst numeric(18,2);
ALTER TABLE trade_journal ADD COLUMN IF NOT EXISTS charge_breakdown jsonb;
ALTER TABLE trade_journal ADD COLUMN IF NOT EXISTS charge_version text;

ALTER TABLE positions ADD COLUMN IF NOT EXISTS exit_charges numeric(18,2);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS entry_charge_breakdown jsonb;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS exit_charge_breakdown jsonb;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS charge_version text;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS charge_breakdown jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS charge_version text;
