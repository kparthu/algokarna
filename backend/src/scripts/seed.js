import { config } from '../config.js';
import { pool, closePool } from '../db.js';

async function main() {
  await pool.query(
    `INSERT INTO users (username, display_name, role) VALUES ('operator', 'K.A.R.N.A. Operator', 'operator')
     ON CONFLICT (username) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO risk_limits (profile) VALUES ('default') ON CONFLICT (profile) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO app_settings (key, value) VALUES
       ('trading_capital', to_jsonb($1::numeric)),
       ('mode', to_jsonb($2::text)),
       ('max_trades_per_day', to_jsonb($3::int)),
       ('ai_model_preference', to_jsonb($4::text))
     ON CONFLICT (key) DO NOTHING`,
    [config.defaultStartingCapital, config.tradingMode, config.maxTradesPerDay, config.aiModelPreference],
  );
  console.log('[seed] defaults ready');
  await closePool();
}

main().catch((error) => {
  console.error('[seed] failed:', error.message);
  process.exit(1);
});
