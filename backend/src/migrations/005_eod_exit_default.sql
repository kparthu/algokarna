-- Set the default end-of-day exit time to 15:05 IST.
ALTER TABLE risk_limits ALTER COLUMN eod_exit_time SET DEFAULT '15:05';
