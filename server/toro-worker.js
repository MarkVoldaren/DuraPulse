import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { createDemandTable } from './toro-database.js';
import { ForecastError, readForecast } from './toro-workbook.js';
import { SnapshotError, readForecastSnapshot } from './toro-snapshot.js';

const { inputPath, stagingPath, snapshot } = workerData;
const db = new DatabaseSync(stagingPath);
try {
  createDemandTable(db);
  db.exec('BEGIN');
  const insert = db.prepare(`
    INSERT INTO toro_demand VALUES (?, ?, ?, ?)
    ON CONFLICT (customer_part_number, plant_id, forecast_date) DO NOTHING
  `);
  const read = snapshot ? readForecastSnapshot : readForecast;
  await read(inputPath, (...values) => insert.run(...values).changes === 1);
  db.exec('COMMIT');
  parentPort.postMessage({ ok: true });
} catch (error) {
  if (error.code?.startsWith('ERR_SQLITE')) throw error;
  if (snapshot && !(error instanceof SnapshotError)) throw error;
  parentPort.postMessage({ error: error instanceof ForecastError || error instanceof SnapshotError
    ? error.message : 'Could not read a valid Toro .xlsx workbook.' });
} finally {
  db.close();
}
