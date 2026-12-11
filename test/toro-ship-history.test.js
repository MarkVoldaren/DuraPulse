import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { historyHeaders, recentHeaders, parseHistoryFile, importHistory, initializeHistory, historyStatus, historyRows, exportHistory, historyDate } from '../server/toro-ship-history.js';

const file = csv => ({ originalname: 'history.csv', buffer: Buffer.from(csv) });
const baseline = (rows = ['0001,11/01/2026,JPlant1,10,1,1', 'old,01/03/2017,Tomah,0,1,0']) => historyHeaders.join(',') + '\n' + rows.join('\n');
const recent = quantity => recentHeaders.join(',') + '\n' + [
  `Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029,0001,item,SO,11/01/2026,Printed,10,${quantity},doc`,
  'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029,0001,item,SO,11/01/2026,Printed,10,3,doc',
  'Toro Company : The Toro Company,new,item,SO,11/20/2026,Printed,0,-2,other',
  'Overall Total,,,,,,20,999,',
].join('\n');

test('baseline and recent updates preserve old keys, aliases, duplicate source lines and replacement semantics', () => {
  const db = openDatabase(':memory:'); initializeHistory(db);
  try {
    importHistory(db, parseHistoryFile(file(baseline())), 'baseline.csv');
    const batch = parseHistoryFile(file(recent(3)), true);
    assert.equal(batch.processedRows, 3); assert.equal(batch.skippedFooterCount, 1);
    assert.equal(batch.rows[0].quantityTotal, 6); assert.equal(batch.rows[0].sourceRowCount, 2);
    for (let i = 0; i < 2; i++) {
      importHistory(db, batch, 'recent.csv', true);
      assert.equal(historyStatus(db).rowCount, 3);
      assert.equal(historyRows(db, { search: '0001' }).rows[0].quantityTotal, 6);
      assert.equal(db.prepare('SELECT count(*) n FROM toro_ship_history_recent').get().n, 3);
    }
    assert.equal(historyStatus(db).recent.insertedKeys, 0);
    importHistory(db, parseHistoryFile(file(recent(9)), true), 'corrected.csv', true);
    assert.equal(historyRows(db, { search: '0001' }).rows[0].quantityTotal, 12);
    assert.equal(historyRows(db, { search: 'old' }).rows[0].quantityTotal, 0);
    const roundtrip = parseHistoryFile(file(exportHistory(db)));
    assert.equal(roundtrip.rows.length, 3);
    importHistory(db, roundtrip, 'roundtrip.csv');
    assert.equal(historyStatus(db).recent, null);
    assert.equal(db.prepare('SELECT count(*) n FROM toro_ship_history_recent').get().n, 0);
  } finally { db.close(); }
});

test('strict validation preserves identifiers and rejects malformed input', () => {
  assert.equal(historyDate('02/29/2024'), '2024-02-29');
  assert.equal(historyDate('02/29/2026'), null); assert.equal(historyDate('11/31/2026'), null);
  assert.equal(parseHistoryFile(file(recent(3).replace(',10,3,doc', ',.45,3,doc')), true).details[0].amount, .45);
  const row = parseHistoryFile(file(baseline(['"0001,\"\"A\"\"",11/1/2026,Unknown Plant,"1,234.5",2,1']))).rows[0];
  assert.equal(row.partNumber, '0001,"A"'); assert.equal(row.quantityTotal, 1234.5); assert.equal(row.plantName, 'Unknown Plant');
  for (const csv of [
    baseline(['a,02/30/2026,Toro,1,1,1']), baseline(['a,11/1/2026,Toro,NaN,1,1']),
    baseline(['a,11/1/2026,Toro,Infinity,1,1']), baseline(['a,11/1/2026,Toro,1,0,1']),
    baseline(['a,11/1/2026,Toro,1,1.5,1']), baseline(['a,11/1/2026,,1,1,1']),
    baseline(['a,11/1/2026,JPlant1,1,1,1', 'a,11/01/2026,Juarez Plant 1,1,1,1']),
    'wrong\nvalue', historyHeaders.join(','), baseline(['"unclosed']),
  ]) assert.throws(() => parseHistoryFile(file(csv)));
  assert.throws(() => parseHistoryFile({ originalname: 'bad.csv', buffer: Buffer.from([0xff]) }), /UTF-8/);
  assert.throws(() => parseHistoryFile(file(recent(3).replace('11/20/2026', 'invalid')), true), e => e.record === 4);
});

test('rollback retains history, recent details and metadata after mid-import failure', () => {
  const db = openDatabase(':memory:'); initializeHistory(db);
  try {
    importHistory(db, parseHistoryFile(file(baseline())), 'baseline.csv');
    importHistory(db, parseHistoryFile(file(recent(3)), true), 'recent.csv', true);
    const before = historyStatus(db), csv = exportHistory(db), details = db.prepare('SELECT * FROM toro_ship_history_recent').all();
    db.exec("CREATE TRIGGER reject_history_status BEFORE INSERT ON toro_ship_history_imports BEGIN SELECT RAISE(ABORT, 'Forced failure'); END");
    for (const isRecent of [true, false]) {
      assert.throws(() => importHistory(db, parseHistoryFile(file(isRecent ? recent(9) : baseline()), isRecent), 'fail.csv', isRecent), /Forced failure/);
      assert.deepEqual(historyStatus(db), before); assert.equal(exportHistory(db), csv);
      assert.deepEqual(db.prepare('SELECT * FROM toro_ship_history_recent').all(), details);
    }
  } finally { db.close(); }
});

test('history survives reopening and paginated totals use the whole filtered dataset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toro-history-')), path = join(dir, 'history.sqlite'); let db;
  try {
    db = openDatabase(path); initializeHistory(db);
    importHistory(db, parseHistoryFile(file(baseline(Array.from({ length: 105 }, (_, i) => `${String(i).padStart(4, '0')},11/20/2026,Toro,2,1,1`)))), 'baseline.csv');
    db.close(); db = openDatabase(path); initializeHistory(db);
    const result = historyRows(db, { plant: 'Toro', start: '2026-11-20', end: '2026-11-20', page: '2' });
    assert.equal(result.rows.length, 50); assert.equal(result.totals.rowCount, 105); assert.equal(result.totals.quantityTotal, 210); assert.equal(result.pageCount, 3);
    assert.equal(historyRows(db, { page: '99' }).page, 3);
    assert.equal(historyRows(db, { search: '%' }).totals.rowCount, 0);
    for (const query of [{ page: '0' }, { start: '2026-02-30' }, { start: '2026-12-01', end: '2026-11-01' }]) assert.throws(() => historyRows(db, query));
  } finally { db?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP imports enforce limits, local access and independent storage', async t => {
  const db = openDatabase(':memory:'), server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); db.close(); }); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/toro-ship-history`;
  const upload = (csv, isRecent = false, headers = {}) => {
    const body = new FormData(); body.set(isRecent ? 'recentShipments' : 'shipHistory', new Blob([csv]), 'history.csv');
    return fetch(`${base}/${isRecent ? 'recent/' : ''}import`, { method: 'POST', body, headers });
  };
  db.exec("INSERT INTO items(item_id) VALUES ('keep')");
  assert.equal((await upload(baseline())).status, 200);
  assert.equal((await upload(recent(3), true)).status, 200);
  const before = await (await fetch(base)).json();
  assert.equal((await upload('invalid')).status, 400);
  assert.deepEqual(await (await fetch(base)).json(), before);
  assert.equal((await upload(baseline(), false, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await upload('x'.repeat(25 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await fetch(`${base}/rows?start=invalid`)).status, 400);
  const download = await fetch(`${base}/export`); assert.match(download.headers.get('content-disposition'), /toro-ship-history.csv/);
  assert.equal(parseHistoryFile(file(await download.text())).rows.length, 3);
  assert.equal(db.prepare('SELECT item_id FROM items').get().item_id, 'keep');
});

test('parts export deduplicates within each plant and includes descriptions for the inclusive date range', async t => {
  const db = openDatabase(':memory:'), server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); db.close(); });
  await once(server, 'listening');
  db.exec("INSERT INTO items(item_id, upc_code, description) VALUES ('one', '0001', 'Toro label')");
  importHistory(db, parseHistoryFile(file(baseline([
    '0001,11/01/2026,JPlant1,10,1,1',
    '0001,11/02/2026,JPlant1,10,1,1',
    '0001,11/02/2026,Tomah,10,1,1',
    'unmatched,11/02/2026,Tomah,10,1,1',
    'outside,11/03/2026,Windom,10,1,1',
  ]))), 'history.csv');

  const url = `http://127.0.0.1:${server.address().port}/api/toro-ship-history/parts-by-plant`;
  const response = await fetch(`${url}?start=2026-11-01&end=2026-11-02&plant=Windom&search=outside`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /toro-parts-by-plant-2026-11-01-to-2026-11-02\.xlsx/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await response.arrayBuffer());
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['Juarez Plant 1', 'Tomah']);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.getSheetValues().slice(1).map(row => row.slice(1))), [
    [['Part number', 'Description'], ['0001', 'Toro label']],
    [['Part number', 'Description'], ['0001', 'Toro label'], ['unmatched', '']],
  ]);
  assert.equal((await fetch(`${url}?start=2026-11-03&end=2026-11-01`)).status, 400);
  assert.equal((await fetch(`${url}?start=2026-11-01`)).status, 400);
});
