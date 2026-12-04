import { closeSync, createReadStream, openSync, writeFileSync } from 'node:fs';
import { forecastStatus } from './toro-database.js';

export const maxSnapshotMiB = 320;
export const maxSnapshotBytes = maxSnapshotMiB * 1024 * 1024;
const maxLineLength = 1024 * 1024;
const format = 'durapulse-toro-forecast';
const version = 1;

export class SnapshotError extends Error {}

export function writeForecastSnapshot(db, path) {
  db.exec('BEGIN');
  try {
    const status = forecastStatus(db);
    return status.importedAt ? writeSnapshotFile(db, status, path) : null;
  } finally {
    db.exec('ROLLBACK');
  }
}

function writeSnapshotFile(db, status, path) {
  const rows = db.prepare(`
    SELECT customer_part_number, plant_id, forecast_date, quantity
    FROM toro_demand ORDER BY customer_part_number, plant_id, forecast_date
  `);
  rows.setReturnArrays(true);
  const fd = openSync(path, 'wx');
  let pending = '';
  let bytes = 0;
  function append(value) {
    const line = JSON.stringify(value) + '\n';
    bytes += Buffer.byteLength(line);
    if (bytes > maxSnapshotBytes || line.length > maxLineLength) {
      throw new SnapshotError('The forecast exceeds the snapshot format size limit.');
    }
    pending += line;
    if (pending.length >= 64 * 1024) {
      writeFileSync(fd, pending);
      pending = '';
    }
  }
  try {
    append({ format, version, importedAt: status.importedAt, demandRowCount: status.demandRowCount });
    for (const row of rows.iterate()) append(row);
    if (pending) writeFileSync(fd, pending);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

async function* snapshotLines(path) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  function decode(chunk) {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new SnapshotError('The forecast snapshot must be valid UTF-8.');
    }
  }
  for await (const chunk of createReadStream(path)) {
    const lines = (pending + decode(chunk)).split('\n');
    pending = lines.pop();
    if (pending.length >= maxLineLength || lines.some(line => line.length >= maxLineLength)) {
      throw new SnapshotError('A forecast snapshot line is too long.');
    }
    yield* lines;
  }
  if (decode() || pending) throw new SnapshotError('The forecast snapshot is truncated.');
}

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date);
  return Number.isFinite(+value) && value.toISOString().slice(0, 10) === date;
}

export async function readForecastSnapshot(path, save) {
  let expected;
  let count = 0;
  for await (const line of snapshotLines(path)) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new SnapshotError(`Invalid JSON on snapshot line ${expected === undefined ? 1 : count + 2}.`);
    }
    if (expected === undefined) {
      if (record?.format !== format || record.version !== version ||
          typeof record.importedAt !== 'string' || !Number.isFinite(Date.parse(record.importedAt)) ||
          !Number.isSafeInteger(record.demandRowCount) || record.demandRowCount < 0) {
        throw new SnapshotError('Invalid or unsupported Toro forecast snapshot header.');
      }
      expected = record.demandRowCount;
      continue;
    }
    if (++count > expected) throw new SnapshotError('The snapshot has more demand rows than its header declares.');
    if (!Array.isArray(record) || record.length !== 4) {
      throw new SnapshotError(`Invalid demand row on snapshot line ${count + 1}.`);
    }
    const [part, plant, date, quantity] = record;
    if (typeof part !== 'string' || !part.trim() || typeof plant !== 'string' || !plant.trim() ||
        !validDate(date) || !Number.isFinite(quantity) || quantity <= 0) {
      throw new SnapshotError(`Invalid demand row on snapshot line ${count + 1}.`);
    }
    if (!save(part, plant, date, quantity)) {
      throw new SnapshotError(`Duplicate demand key on snapshot line ${count + 1}.`);
    }
  }
  if (count !== expected) throw new SnapshotError('The snapshot demand row count does not match its header.');
}
