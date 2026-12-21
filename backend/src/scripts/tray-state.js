// Prints open paper/live position counts for the tray controller safety checks.
// No credentials or database URLs are printed.
import { one, closePool } from '../db.js';

async function main() {
  const paper = await one(`SELECT count(*)::int AS count FROM positions WHERE mode = 'paper' AND status = 'OPEN'`);
  const live = await one(`SELECT count(*)::int AS count FROM positions WHERE mode = 'live' AND status = 'OPEN'`);
  console.log(JSON.stringify({
    paper_open_positions: paper?.count ?? 0,
    live_open_positions: live?.count ?? 0,
  }));
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
} finally {
  await closePool();
}
