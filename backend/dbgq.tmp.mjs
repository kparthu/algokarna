import { many, one } from './src/db.js';
const r = await one(`SELECT max(ts) AS max_ts, count(*)::int AS n FROM candles WHERE interval='FIVE_MINUTE' AND instrument_token = (SELECT instrument_token FROM instruments WHERE option_type='PE' ORDER BY strike DESC LIMIT 1)`);
console.log(r);
const latest = await many(`SELECT instrument_token, source, is_complete, ts FROM candles ORDER BY ts DESC LIMIT 8`);
console.log(latest);
const opt = await many(`SELECT c.instrument_token, c.source, c.is_complete, max(c.ts) AS ts, count(*)::int AS n FROM candles c JOIN instruments i ON i.instrument_token=c.instrument_token WHERE i.option_type IS NOT NULL AND c.interval='FIVE_MINUTE' GROUP BY c.instrument_token, c.source, c.is_complete ORDER BY ts DESC LIMIT 10`);
console.log(opt);
