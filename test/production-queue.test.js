import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { parse } from 'csv-parse/sync';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { replaceDictionary } from '../server/dictionaries.js';
import { partChoices, resolvePart, searchParts } from '../server/queue-parts.js';
import { activeSession, queueState } from '../server/queue-database.js';
import { choosePartRoute } from '../server/queue-demand.js';
import { calculateCombo, centralToday, evaluateRoute, needStatus, validateRoutes } from '../shared/queue.js';

function setup(db) {
  createApp(db);
  replaceDictionary(db, 'material', [['FilmRaw', 'Material', 'V800'], ['LamRaw', 'Laminate', '467MP']]);
  const insert = db.prepare('INSERT INTO items(item_id,item_name,upc_code,label_length,label_width,colors,cutouts,base_price) VALUES(?,?,?,?,?,?,?,?)');
  insert.run('1', 'Part, "A" RevD', '0001', '2', '3', 'black', '2', '1.5');
  insert.run('2', 'Part B Rev1', '0001', '2', '3', 'white', '4', '2');
  insert.run('3', 'Incomplete', '0003', null, null, null, null, null);
  db.prepare('UPDATE items SET description=? WHERE item_id=?').run('Warning decal Rev D', '1');
  db.prepare('UPDATE items SET description=? WHERE item_id=?').run('Warning decal Rev1', '2');
  for (const itemId of ['1', '2']) {
    db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run(itemId, 'Part', `bom${itemId}`, 'Production', 'Yes');
    for (const [n, name] of ['FilmRaw', 'LamRaw'].entries()) db.prepare('INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES(?,?,?,?)').run(`bom${itemId}`, 'r1', String(n), name);
  }
}
async function start(db, t) {
  const server = createApp(db).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async path => (await fetch(base + path)).json();
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const state = () => get('/api/production-queue');
  const context = async () => { const s = (await state()).session; return { sessionId: s?.id ?? null, sessionVersion: s?.version ?? null }; };
  return { get, post, state, raw: path => fetch(base + path), context,
    async newSession(label = 'Test queue') { const response = await post('/api/production-queue/sessions', { ...await context(), requestId: randomUUID(), label }); assert.equal(response.status, 200); return response.json(); },
    async demand(itemId, quantity = 10, date = '2026-12-01', more = {}) { const response = await post('/api/production-queue/demand', { ...await context(), requestId: randomUUID(), itemId, quantity, firstNeedDate: date, ...more }); assert.equal(response.status, 200, JSON.stringify(await response.clone().json())); return response.json(); },
    async exportBody(type = 'COMBO') { const s = await state(); const rows = s.rows.filter(r => r.routeId === s.rows[0].routeId); return { ...await context(), requestId: randomUUID(), routeId: rows[0].routeId, rows: rows.map(r => ({ id: r.id, version: r.version })), type, input: { sheetCount: 100, length: 26, width: 29 }, unitOverrides: {} }; },
  };
}

test('route seeds, grouped conditions, priority ties, source ambiguity, and missing fields', () => {
  const db = openDatabase(':memory:');
  try {
    setup(db);
    const routes = JSON.parse(db.prepare('SELECT routes FROM queue_routes').get().routes);
    assert.equal(routes.length, 21); validateRoutes(routes);
    const ready = resolvePart(db, '1');
    assert.equal(ready.needsInfo, false); assert.equal(ready.revision, 'RevD'); assert.equal(ready.material, 'V800');
    assert.equal(evaluateRoute(ready, routes).route.name, 'V800');
    assert.equal(resolvePart(db, '3').needsInfo, true);
    assert.equal(searchParts(db, '0001').length, 2);
    assert.equal(searchParts(db, 'Part, "A"').length, 1);
    const stored = structuredClone(routes); stored.push({ id: 'tie-a', name: 'First tie', enabled: true, priority: 0, position: 22, length: 1, width: 1, groups: [[{ kind: 'text', field: 'material', operator: 'equals', value: 'v800' }, { kind: 'dimensions', length: 3, width: 2 }]] });
    assert.equal(evaluateRoute(ready, stored).route.name, 'First tie');
    assert.throws(() => validateRoutes(routes.filter(r => r.id !== 'unrouted')));
    const bad = structuredClone(routes); bad[0].name = 'UNROUTED'; assert.throws(() => validateRoutes(bad));
    db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run('1', 'Part', 'extra', 'Other BOM', 'Yes');
    assert.throws(() => resolvePart(db, '1'), /Choose a BOM/);
    assert.equal(partChoices(db, '1').boms.length, 2);
    assert.equal(resolvePart(db, '1', 'bom1').bomId, 'bom1');
    db.prepare('INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES(?,?,?,?)').run('bom1', 'r2', '2', 'FilmRaw');
    assert.throws(() => resolvePart(db, '1', 'bom1'), /Choose a BOM revision/);
    assert.equal(resolvePart(db, '1', 'bom1', 'r1').revisionId, 'r1');
    assert.throws(() => resolvePart(db, '1', 'extra', 'r1'), /does not belong/);
  } finally { db.close(); }
});

test('refreshing a queue row applies new material mappings and preserves demand', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  setup(db);
  replaceDictionary(db, 'material', [['OtherFilm', 'Material', 'V800']]);
  const api = await start(db, t);
  await api.demand('1', 25, '2026-12-01', { plant: 'Windom' });
  const before = await api.state();
  const [row] = before.rows;
  assert.equal(row.material, null);
  assert.equal(row.construction, null);
  const path = '/api/production-queue/refresh-data';
  const request = { ...await api.context(), requestId: randomUUID(), routeId: row.routeId, rows: [{ id: row.id, version: row.version }] };
  const requirements = `/api/production-queue/requirements/${row.id}`;
  const { demands } = await api.get(requirements);
  replaceDictionary(db, 'material', [['FilmRaw', 'Material', 'V800'], ['LamRaw', 'Laminate', '467MP']]);
  const response = await api.post(path, request);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).moved, true);
  const after = await api.state();
  const [updated] = after.rows;
  assert.equal(updated.id, row.id);
  assert.equal(updated.material, 'V800');
  assert.equal(updated.construction, 'Laminate: 467MP');
  assert.equal(updated.routeName, 'V800');
  assert.equal(updated.quantity, row.quantity);
  assert.equal(updated.firstNeedDate, row.firstNeedDate);
  assert.equal(updated.plants, 'Windom');
  assert.deepEqual((await api.get(requirements)).demands, demands);
  assert.equal((await api.post(path, request)).status, 200);
  assert.equal((await api.post(path, { ...request, requestId: randomUUID() })).status, 409);
  assert.equal((await api.state()).session.version, after.session.version);
});

test('queue revision comes from description using JITFormat revision rules', () => {
  const db = openDatabase(':memory:');
  try {
    setup(db);
    for (const [description, expected] of [['Decal Rev B', 'RevB'], ['Decal rev12', 'Rev12'], ['Decal Rev-', 'Rev-'], ['Plain decal', null], [null, null]]) {
      db.prepare('UPDATE items SET description=? WHERE item_id=?').run(description, '1');
      const part = resolvePart(db, '1');
      assert.equal(part.description, description);
      assert.equal(part.revision, expected);
      assert.equal(part.warnings.includes('Revision is missing or invalid.'), expected === null);
      assert.equal(part.unavailableFields.includes('Description'), description === null);
    }
  } finally { db.close(); }
});

test('Need More Info requires two missing production fields and respects route priority', () => {
  const db = openDatabase(':memory:');
  try {
    setup(db);
    const routes = JSON.parse(db.prepare('SELECT routes FROM queue_routes').get().routes);
    db.prepare("DELETE FROM bom_components WHERE component_name='LamRaw'").run();
    let part = resolvePart(db, '1');
    assert.equal(part.missingInformationCount, 1);
    assert.equal(part.needsInfo, false);
    assert.equal(choosePartRoute(part, routes).route.id, 'v800');
    db.prepare("UPDATE items SET description=NULL,item_name='0001-1700' WHERE item_id='1'").run();
    part = resolvePart(db, '1');
    assert.equal(part.missingInformationCount, 2);
    assert.equal(part.needsInfo, true);
    assert.equal(choosePartRoute(part, routes).route.id, 'need-more-info');
    assert.equal(choosePartRoute({ ...part, isOutsourced: true }, routes).route.id, 'outsourced');
    db.prepare("UPDATE items SET item_name='D553-1386',upc_code='D553' WHERE item_id='1'").run();
    part = resolvePart(db, '1');
    assert.equal(part.missingInformationCount, 1);
    assert.equal(part.needsInfo, false);
    assert.equal(choosePartRoute(part, routes).route.id, 'v800');
  } finally { db.close(); }
});

test('combo arithmetic matches JITFormat, handles zero unit, and validates override boundaries', () => {
  const row = { id: 'a', partNumber: '0001', quantity: 1000, labelLength: 2, labelWidth: 3, unit: 2, cutouts: 4, normalizedColors: ['Black'] };
  const input = { sheetCount: 100, length: 26, width: 29 };
  const metrics = calculateCombo([row], input);
  assert.equal(metrics.rows[0].overageQuantity, 50); assert.equal(metrics.rows[0].automaticNumberUp, 11); assert.equal(metrics.rows[0].calculatedRunQuantity, 1100);
  assert.equal(metrics.totalSqInUsed, 2.1875 * 3.1875 * 11); assert.equal(metrics.expectedRevenue, 1100 * .95 * 2);
  assert.equal(metrics.quoteWidth, 26 / 11); assert.equal(metrics.averageCutouts, 4);
  const small = calculateCombo([{ ...row, quantity: 1 }], input, {}, { a: 0 });
  assert.equal(small.rows[0].overageQuantity, 20); assert.equal(small.expectedRevenue, 0); assert.equal(small.hasInvalidRows, false);
  assert.equal(calculateCombo([row], input, { a: 10 }).hasInvalidRows, true);
  assert.equal(calculateCombo([row], input, { a: 11.5 }).hasInvalidRows, true);
  assert.equal(calculateCombo([{ ...row, unit: null }], input).hasInvalidRows, true);
  assert.equal(calculateCombo([row], input, {}, { a: null }).hasInvalidRows, true);
  assert.throws(() => calculateCombo([row], { ...input, sheetCount: 1.5 }));
  assert.equal(centralToday(new Date('2026-11-16T02:00:00Z')), '2026-11-15');
  assert.equal(needStatus('2026-11-15', '2026-11-15'), 'red');
  assert.equal(needStatus('2026-11-27', '2026-11-15'), 'yellow');
  assert.equal(needStatus('2026-12-11', '2026-11-15'), 'green');
  assert.equal(needStatus('2027-01-01', '2026-11-15'), null);
  assert.equal(needStatus('2026-02-30', '2026-11-15'), null);
});

test('manual demand accumulates idempotently, queue snapshots survive source replacement, route versions are captured', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close()); setup(db);
  const app = await start(db, t);
  assert.ok((await app.state()).session);
  await app.newSession();
  const body = { ...await app.context(), requestId: randomUUID(), itemId: '1', quantity: 20, firstNeedDate: '2026-12-01' };
  const first = await app.post('/api/production-queue/demand', body); assert.equal(first.status, 200);
  const replay = await app.post('/api/production-queue/demand', body); assert.deepEqual(await replay.json(), await first.json());
  await app.demand('1', 5, '2026-11-20');
  let state = await app.state();
  assert.equal(state.rows.length, 1); assert.equal(state.rows[0].quantity, 25); assert.equal(state.rows[0].firstNeedDate, '2026-11-20');
  const reqs = await app.get(`/api/production-queue/requirements/${state.rows[0].id}`); assert.equal(reqs.demands.length, 2);
  const config = await app.get('/api/queue-routes'); const routes = structuredClone(config.routes); routes.find(r => r.name === 'V800').name = 'New V800';
  assert.equal((await app.post('/api/queue-routes/save', { version: config.version, routes })).status, 200);
  assert.equal((await app.post('/api/queue-routes/save', { version: config.version, routes })).status, 409);
  assert.equal((await app.post('/api/queue-routes/test', { routes, itemId: '1' })).status, 200);
  assert.equal((await app.state()).routes.find(r => r.id === 'v800').name, 'V800');
  await app.demand('3'); state = await app.state(); assert.equal(state.rows.find(r => r.itemId === '3').routeName, 'Need More Info');
  db.exec("DELETE FROM items; DELETE FROM bom_connectors; DELETE FROM bom_components");
  const after = await app.state(); assert.deepEqual(after.rows, state.rows);
  assert.equal((await app.post('/api/production-queue/empty', { ...body, requestId: randomUUID() })).status, 409);
  await app.newSession('Second'); assert.equal((await app.state()).rows.length, 0); assert.equal((await app.state()).routes.find(r => r.id === 'v800').name, 'New V800');
});

test('combo export, workbook/CSV contents, concurrency, restore conflicts and history persistence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'durapulse-queue-'));
  const path = join(dir, 'queue.sqlite'), db = openDatabase(path);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  setup(db); const app = await start(db, t); await app.newSession(); await app.demand('1', 100);
  let body = await app.exportBody();
  const rowId = body.rows[0].id; body.unitOverrides[rowId] = 2.5;
  const readOnly = await app.raw('/api/production-queue/workbook?all=1');
  assert.equal(readOnly.status, 200); const routeBook = new ExcelJS.Workbook(); await routeBook.xlsx.load(Buffer.from(await readOnly.arrayBuffer()));
  assert.equal(routeBook.worksheets.length, 21); assert.equal((await app.state()).rows.length, 1);
  const wrong = { ...body, requestId: randomUUID(), rows: [...body.rows, { id: 'missing', version: 1 }] };
  assert.equal((await app.post('/api/production-exports', wrong)).status, 409);
  db.exec(`CREATE TRIGGER fail_export BEFORE INSERT ON queue_export_rows BEGIN SELECT RAISE(ABORT, 'Forced export snapshot failure'); END`);
  assert.equal((await app.post('/api/production-exports', body)).status, 500);
  assert.equal(db.prepare('SELECT count(*) n FROM queue_exports').get().n, 0); assert.equal((await app.state()).rows.length, 1);
  db.exec('DROP TRIGGER fail_export');
  const results = await Promise.all([app.post('/api/production-exports', body), app.post('/api/production-exports', body)]);
  assert.ok(results.every(r => r.status === 200)); const a = await results[0].json(), b = await results[1].json(); assert.equal(a.batchId, b.batchId);
  assert.equal((await app.state()).rows.length, 0);
  const history = await app.get('/api/production-exports'); assert.equal(history.batches.length, 1); assert.equal(history.batches[0].hasFiles, true);
  const csv = parse(await (await app.raw(`/api/production-exports/${a.batchId}/csv`)).text());
  assert.deepEqual(csv[0], ['ID', 'Assembly', 'Date', 'Qty']); assert.equal(csv[1][1], 'Part, "A" RevD'); assert.equal(csv[1][2], '12/1/2026'); assert.equal(csv[1][3], '200');
  const book = new ExcelJS.Workbook(); await book.xlsx.load(Buffer.from(await (await app.raw(`/api/production-exports/${a.batchId}/xlsx`)).arrayBuffer()));
  assert.equal(book.worksheets[0].name, 'Combo Export');
  assert.ok(book.worksheets[0].getColumn(1).values.includes('0001'));
  const snapshot = await app.get(`/api/production-exports/${a.batchId}`); assert.equal(snapshot.rows[0].unit, 2.5);
  await app.demand('1', 1);
  assert.equal((await app.post(`/api/production-exports/${a.batchId}/restore`, { ...await app.context(), requestId: randomUUID() })).status, 409);
  await app.post('/api/production-queue/empty', { ...await app.context(), requestId: randomUUID() });
  await app.newSession('Restore target');
  db.exec('DELETE FROM items; DELETE FROM bom_connectors; DELETE FROM bom_components');
  assert.equal((await app.post(`/api/production-exports/${a.batchId}/restore`, { ...await app.context(), requestId: randomUUID() })).status, 200);
  assert.equal((await app.state()).rows[0].unit, 2.5); assert.equal((await app.state()).rows[0].quantity, 100);
  assert.equal((await app.post(`/api/production-exports/${a.batchId}/restore`, { ...await app.context(), requestId: randomUUID() })).status, 409);
  const manual = await app.post('/api/production-exports', await app.exportBody('MANUAL')); const manualId = (await manual.json()).batchId;
  assert.equal((await app.post(`/api/production-exports/${manualId}/finalize`, { url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await app.post(`/api/production-exports/${manualId}/finalize`, { url: 'https://example.netsuite.com/app/accounting/transactions/workord.nl?id=1' })).status, 200);
  assert.equal((await app.post(`/api/production-exports/${manualId}/restore`, { ...await app.context(), requestId: randomUUID() })).status, 409);
  const reopened = openDatabase(path); try { createApp(reopened); assert.equal(reopened.prepare('SELECT count(*) n FROM queue_exports').get().n, 2); assert.ok(activeSession(reopened)); } finally { reopened.close(); }
  assert.equal((await app.post(`/api/production-exports/${manualId}/delete`, {})).status, 200); assert.equal((await app.state()).rows.length, 0);
  assert.equal((await app.post('/api/production-queue/sessions', { ...await app.context(), requestId: randomUUID(), label: 'blocked' }, { Origin: 'https://example.com' })).status, 403);
});
