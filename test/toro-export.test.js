import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'csv-parse/sync';
import { openDatabase } from '../server/database.js';
import { createForecastSchema } from '../server/toro-database.js';
import { exportToroForecast } from '../server/toro-export.js';

test('exports the JIT CSV layout with 16 Monday buckets and only upcoming demand', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createForecastSchema(db);
  const insert = db.prepare('INSERT INTO toro_demand VALUES (?, ?, ?, ?)');
  for (const [part, plant, date, quantity] of [
    ['001', '004', '2026-11-09', 99],
    ['001', '004', '2026-11-10', 2],
    ['001', '004', '2026-11-15', 3],
    ['001', '004', '2026-11-16', 4],
    ['001', '004', '2027-02-28', 7],
    ['001', '004', '2027-03-01', 99],
    ['001', '005', '2026-11-10', 6],
    ['002,"A"', '004', '2026-11-15', 8],
    ['past only', '004', '2026-11-09', 1],
    ['future only', '004', '2027-03-01', 1],
  ]) insert.run(part, plant, date, quantity);

  // Wednesday in UTC, still Tuesday in Chicago.
  const now = new Date('2026-11-11T02:00:00Z');
  const { csv, filename } = exportToroForecast(db, now);
  const header = 'PartNumber,PlantOrCode,11/9/2026,11/16/2026,11/23/2026,11/30/2026,12/7/2026,12/14/2026,12/21/2026,12/28/2026,1/4/2027,1/11/2027,1/18/2027,1/25/2027,2/1/2027,2/8/2027,2/15/2027,2/22/2027\r\n';
  assert.equal(filename, '16-week-Toro-Forecast-2026-11-09.csv');
  assert.ok(csv.startsWith(header));
  assert.ok(csv.endsWith('\r\n'));
  assert.deepEqual(parse(csv).slice(1), [
    ['001', '004', '5', '4', ...Array(13).fill('0'), '7'],
    ['001', '005', '6', ...Array(15).fill('0')],
    ['002,"A"', '004', '8', ...Array(15).fill('0')],
  ]);

  const monday = parse(exportToroForecast(db, new Date('2026-11-09T16:00:00Z')).csv);
  assert.equal(monday[1][2], '104');
  db.exec('DELETE FROM toro_demand');
  assert.equal(exportToroForecast(db, now).csv, header);
});
