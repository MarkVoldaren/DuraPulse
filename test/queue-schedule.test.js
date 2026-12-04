import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { activeSession, createQueueSchema, transaction, queueState } from '../server/queue-database.js';
import { schedulePreview, applySchedule, fourMonthsAfter } from '../server/queue-schedule.js';
import { forecastShipment } from '../server/toro-sales.js';
import { appendDemand } from '../server/queue-demand.js';
import { toroRequirements } from '../server/toro-requirements.js';
import { replaceDictionary } from '../server/dictionaries.js';

const today = '2026-11-19';
function setup() {
  const db = openDatabase(':memory:');
  let calculationDate = today;
  const app = createApp(db, { queueClock: () => new Date(`${calculationDate}T18:00:00Z`) });
  db.prepare('INSERT INTO toro_import_status VALUES(1,?,?,?)').run(`${today}T12:00:00Z`, 1, 1);
  db.prepare('INSERT INTO import_summary VALUES(1,?)').run(JSON.stringify({ importedAt: `${today}T11:00:00Z` }));
  return { db, app, setToday: date => { calculationDate = date; } };
}
function item(db, id, fields = {}) {
  const data = { item_id: id, item_name: `Item ${id}`, upc_code: id, description: 'Decal Rev A', label_length: '2', label_width: '3',
    colors: 'black', base_price: '1', on_hand: '0', on_order: '0', ...fields };
  const columns = Object.keys(data);
  db.prepare(`INSERT INTO items(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...Object.values(data));
}
const demand = (db, part, plant, date, qty) => db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)').run(part, plant, date, qty);
const preview = (db, mode = 'append', date = today) => schedulePreview(db, activeSession(db), mode, date);

test('Toro sales coverage reconciles past-due and upcoming demand against stock, WIP and timely queue demand', async t => {
  const { db, app } = setup();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); db.close(); });
  const post = (action, body) => fetch('http://127.0.0.1:' + server.address().port + '/api/production-queue/sales-coverage/' + action,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const session = () => { const { id, version } = activeSession(db); return { sessionId: id, sessionVersion: version }; };
  assert.equal((await post('preview', session())).status, 400);
  item(db, 'A', { on_hand: '5', on_order: '3' });
  item(db, 'B', { on_hand: '4' });
  const insert = db.prepare('INSERT INTO sales_orders(name,upc_code,delivery_requested,quantity,quantity_fulfilled_received,status,ship_date) VALUES(?,?,?,?,?,?,?)');
  const windom = 'Toro Company : The Toro Company - 02';
  insert.run(windom, 'A', '11/19/2026', '10', '3', 'Pending Approval', '12/18/2026');
  insert.run('Toro Company : The Toro Company - 06', 'A', '12/18/2026', '6', '0', 'Partially Fulfilled', '11/23/2026');
  insert.run(windom, 'A', '', '4', '0', 'Pending Fulfillment', '11/30/2026');
  insert.run(windom, 'A', '11/23/2026', '99', '0', 'Pending Fulfillment', '12/17/2026');
  insert.run(windom, 'A', '12/18/2026', '99', '0', 'Pending Fulfillment', '11/18/2026');
  insert.run(windom, 'A', '11/23/2026', '99', '0', 'Closed', '11/23/2026');
  insert.run('Other Company', 'A', '11/23/2026', '99', '0', 'Pending Fulfillment', '11/23/2026');
  insert.run(windom, 'B', '12/18/2026', '4', '0', 'Pending Fulfillment', '11/23/2026');
  insert.run(windom, 'UNKNOWN', '', '1', '0', 'Pending Fulfillment', '11/23/2026');
  insert.run(windom, 'NO-SHIP', '11/23/2026', '1', '0', 'Pending Fulfillment', '');
  insert.run(windom, 'NO-DELIVERY', '', '1', '0', 'Pending Approval', '11/23/2026');
  db.prepare('INSERT INTO sales_orders_status VALUES(1,?,9)').run(today);
  transaction(db, () => {
    appendDemand(db, activeSession(db), { itemId: 'A', quantity: 2, firstNeedDate: '2026-11-23', source: { kind: 'manual', key: 'early' } });
    appendDemand(db, activeSession(db), { itemId: 'A', quantity: 10, firstNeedDate: '2026-12-01', source: { kind: 'manual', key: 'late' } });
  });
  const check = async () => {
    const response = await post('preview', session());
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await check();
  assert.deepEqual(first.rows.find(row => row.partNumber === 'A'), {
    partNumber: 'A', itemId: 'A', demand: 116, onHand: 5, wip: 3, stockShortage: 108, quantity: 106, firstNeedDate: '2026-11-18',
  });
  assert.equal(first.rows.find(row => row.partNumber === 'B').stockShortage, 0);
  assert.deepEqual(first.issues.map(({ partNumber, reason }) => [partNumber, reason]), [
    ['UNKNOWN', 'No matching item.'],
    ['NO-SHIP', 'Missing or invalid Ship Date.'],
    ['NO-DELIVERY', 'Missing or invalid Delivery Requested.'],
  ]);
  db.exec("UPDATE sales_orders_status SET importedAt='2026-11-19T18:00:00Z'");
  assert.equal((await post('apply', { ...session(), token: first.token, requestId: randomUUID() })).status, 409);
  const latest = await check();
  const body = { ...session(), token: latest.token, requestId: randomUUID() };
  const applied = await post('apply', body);
  assert.equal(applied.status, 200);
  assert.deepEqual(await (await post('apply', body)).json(), await applied.json());
  assert.equal(queueState(db).rows[0].quantity, 118);
  assert.equal(queueState(db).rows[0].firstNeedDate, '2026-11-18');
  assert.equal((await check()).changes.length, 0);
  db.exec("UPDATE items SET on_hand='116' WHERE item_id='A'");
  const covered = await check();
  assert.equal(covered.changes[0].quantity, 0);
  assert.equal((await post('apply', { ...session(), token: covered.token, requestId: randomUUID() })).status, 200);
  assert.equal(queueState(db).rows[0].quantity, 12);
  assert.equal(queueState(db).rows[0].firstNeedDate, '2026-11-23');
});

test('Bush Hog coverage consumes stock and WIP in need order and applies the Run Qty floor once per item', async t => {
  const { db, app } = setup();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); db.close(); });
  const post = (action, body = {}) => {
    const { id, version } = activeSession(db);
    return fetch(`http://127.0.0.1:${server.address().port}/api/production-queue/sales-coverage/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: id, sessionVersion: version, scope: 'bush-hog', ...body }),
    });
  };
  item(db, 'A', { item_name: 'A-1386', on_hand: '5', on_order: '3' });
  item(db, 'B');
  item(db, 'C', { on_hand: '10' });
  item(db, 'Other');
  replaceDictionary(db, 'bush-hog', [['A-1386', '20', '50', '150'], ['B', '10'], ['C', '30']]);
  const insert = db.prepare('INSERT INTO sales_orders(name,item,upc_code,delivery_requested,ship_date,quantity,quantity_fulfilled_received,status) VALUES(?,?,?,?,?,?,?,?)');
  const add = (name, upc, need, quantity, fulfilled = '0', status = 'Pending Fulfillment', shipDate = need) =>
    insert.run('Bush Hog', name, upc, need, shipDate, quantity, fulfilled, status);
  add('A-1386', '', '2027-01-28', '4');
  add('', 'A', '2026-11-18', '9', '2');
  add('', 'A', '', '3', '0', 'Pending Fulfillment', '2026-11-23');
  add('', 'A', '2026-11-20', '90', '0', 'Closed');
  add('', 'B', '2026-11-20', '25');
  add('', 'C', '2026-11-20', '5');
  add('', 'Other', '2026-11-20', '200');
  db.prepare('INSERT INTO sales_orders_status VALUES(1,?,7)').run(today);
  const check = async () => {
    const response = await post('preview');
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await check();
  assert.deepEqual(first.issues, []);
  assert.deepEqual(first.rows.map(row => [row.partNumber, row.stockShortage, row.quantity, row.firstNeedDate]), [
    ['A-1386', 6, 20, '2026-11-23'], ['B', 25, 25, '2026-11-20'], ['C', 0, 0, null],
  ]);
  assert.equal((await post('apply', { token: first.token, scope: 'toro', requestId: randomUUID() })).status, 409);
  assert.equal((await post('apply', { token: first.token, requestId: randomUUID() })).status, 200);
  assert.equal((await check()).changes.length, 0);
  assert.deepEqual(queueState(db).rows.map(row => [row.partNumber, row.quantity]).sort(), [['A', 20], ['B', 25]]);
  assert.deepEqual(db.prepare("SELECT DISTINCT json_extract(source,'$.kind') AS kind FROM queue_demands").all().map(row => row.kind), ['bushHogSalesCoverage']);
});

test('Toro requirements keep 16 Monday buckets and group monthly demand by original date and plant', t => {
  const { db } = setup(); t.after(() => db.close());
  item(db, 'A', { upc_code: '001-A', item_name: 'Internal A' });
  item(db, 'B', { upc_code: 'Internal A' });
  demand(db, ' 001-a ', '1002', '2026-11-30', 8);
  demand(db, '001-A', '1027', '2026-12-01', 12);
  demand(db, '001-A', '1002', '2027-03-08', 20);
  demand(db, 'Internal A', '1002', '2026-11-30', 99);
  const { plants, weekly, monthly } = toroRequirements(db, { itemId: 'A' }, today);
  assert.deepEqual(plants, ['1002', '1027']);
  assert.equal(weekly.rows.length, 16);
  assert.deepEqual(weekly.rows[0], { date: '2026-11-16', quantities: [0, 0], total: 0 });
  assert.deepEqual(weekly.rows[2], { date: '2026-11-30', quantities: [8, 12], total: 20 });
  assert.deepEqual(weekly.totals, [8, 12]);
  assert.deepEqual(monthly.rows.map(row => [row.date, row.total]), [['2026-11', 8], ['2026-12', 12], ['2027-03', 20]]);
  assert.deepEqual(monthly.totals, [28, 12]);
});

test('shared coverage is consumed once across plants and partial shortages determine first need and quantity', t => {
  const { db } = setup(); t.after(() => db.close());
  item(db, 'A', { on_hand: '50', on_order: '25' });
  demand(db, 'A', '1002', '2026-11-30', 50); // ship Nov 24
  demand(db, 'A', '1027', '2026-11-26', 50); // ship Nov 25
  demand(db, 'A', '1006', '2026-12-01', 30); // ship Nov 30
  const p = preview(db), row = p.rows[0];
  assert.equal(row.firstNeedDate, '2026-11-25');
  assert.equal(row.quantity, 55); assert.equal(row.eligible, true);
  assert.deepEqual(row.lines.map(l => l.uncovered), [0, 25, 30]);
  assert.deepEqual(row.lines.map(l => l.coverageAfter), [25, 0, 0]);
  assert.equal(p.summary.parts, 1); assert.equal(p.summary.quantity, 55);
  transaction(db, () => applySchedule(db, activeSession(db), p, 'build-1'));
  const state = queueState(db);
  assert.equal(state.rows[0].quantity, 55);
  assert.equal(state.rows[0].revision, 'RevA');
  assert.equal(state.rows[0].plants, '1002 | 1027 | 1006');
  const source = JSON.parse(db.prepare('SELECT source FROM queue_demands').get().source);
  assert.equal(source.kind, 'schedule'); assert.deepEqual(source.lines, row.lines);
});

test('28 day cutoff is strict; four calendar months clamp at month-end and exclude end ship date', t => {
  const { db } = setup(); t.after(() => db.close());
  assert.equal(fourMonthsAfter('2026-10-31'), '2027-02-28');
  assert.equal(fourMonthsAfter('2027-10-31'), '2028-02-29');
  assert.equal(fourMonthsAfter('2026-11-19'), '2027-03-19');
  for (const id of ['day27', 'day28', 'window']) item(db, id);
  demand(db, 'day27', '1002', '2026-12-17', 10); // Tuesday Dec 15 = 26 days
  demand(db, 'day28', '1027', '2026-12-18', 10); // Wednesday Dec 16 = 27
  // Use a calculation date with an exact 28-day Wednesday cutoff.
  const date = '2026-11-18';
  const p = preview(db, 'append', date);
  assert.equal(p.rows.find(r => r.itemId === 'day27').eligible, true);
  assert.equal(p.rows.find(r => r.itemId === 'day28').firstNeedDate, '2026-12-16');
  assert.equal(p.rows.find(r => r.itemId === 'day28').eligible, false);
  demand(db, 'window', '1006', '2026-11-18', 1); // today substitution
  demand(db, 'window', '1105', '2027-03-22', 30); // Friday March 19 excluded
  demand(db, 'window', '1030', '2027-04-09', 20); // March 18 included despite later delivery
  const row = preview(db).rows.find(r => r.itemId === 'window');
  assert.equal(row.quantity, 21);
  assert.ok(row.lines.every(l => l.shipDate < '2027-03-19'));
});

test('fallback plant uses Juarez 1030 and held or overdue dates consume stock today', t => {
  const { db } = setup(); t.after(() => db.close()); item(db, 'A');
  assert.equal(forecastShipment('unknown', '2026-12-18', today).date, null);
  assert.equal(forecastShipment('unknown', '2026-12-18', today, { fallbackToJuarez: true }).date, forecastShipment('1030', '2026-12-18', today).date);
  demand(db, 'A', '9999', '2026-12-18', 12);
  demand(db, 'A', '1002', '2026-11-21', 5); // weekend
  demand(db, 'A', '1105', '2026-11-20', 7); // cannot meet delivery
  demand(db, 'A', '1002', '2026-11-10', 3); // past date
  const p = preview(db), row = p.rows[0];
  assert.equal(row.firstNeedDate, today); assert.equal(row.quantity, 27);
  assert.equal(p.summary.substitutedDates, 3);
  assert.equal(row.lines.find(l => l.plant === '9999').shipDate, '2026-11-26');
});

test('matching, blank/negative/formatted stock, ambiguity and BOM failures are reported', t => {
  const { db } = setup(); t.after(() => db.close());
  item(db, 'A', { on_hand: '-20', on_order: null });
  item(db, 'B', { on_hand: '1,000', on_order: '25' });
  item(db, 'exact', { on_hand: '10' });
  item(db, 'bad', { on_hand: 'not a number' });
  item(db, 'duplicate1', { upc_code: 'DUP' }); item(db, 'duplicate2', { upc_code: 'DUP' });
  item(db, 'bom');
  for (const b of ['b1', 'b2']) db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run('bom', 'bom', b, b, 'No');
  // UPC match beats an item-name match on another item.
  item(db, 'other', { item_name: 'A' });
  for (const id of ['A', 'B', 'bad', 'DUP', 'missing', 'bom', 'exact']) demand(db, id, '1006', '2026-11-18', 10);
  const p = preview(db);
  assert.equal(p.rows.find(r => r.itemId === 'A').quantity, 10);
  assert.equal(p.rows.find(r => r.itemId === 'B').quantity, 0);
  assert.equal(p.rows.find(r => r.itemId === 'B').eligible, false);
  assert.equal(p.rows.find(r => r.itemId === 'exact').firstNeedDate, null);
  assert.equal(p.rows.find(r => r.itemId === 'exact').quantity, 0);
  assert.equal(p.issues.length, 4);
  assert.match(p.issues.find(r => r.partNumber === 'bom').reason, /Choose a BOM/);
  assert.match(p.issues.find(r => r.partNumber === 'bad').reason, /Invalid On Hand/);
  assert.equal(p.rows.filter(r => r.itemId === 'other').length, 0);
  db.prepare("UPDATE items SET upc_code='ALT' WHERE item_id='A'").run();
  const fallback = preview(db);
  assert.equal(fallback.rows.find(r => r.itemId === 'other').quantity, 10);
});

test('Append repeats intentionally, Replace clears manual demand, routes use the appropriate configuration', t => {
  const { db } = setup(); t.after(() => db.close()); item(db, 'A');
  demand(db, 'A', '1006', '2026-11-18', 10);
  appendDemand(db, activeSession(db), { itemId: 'A', quantity: 3, firstNeedDate: '2026-11-17', source: { kind: 'manual', key: 'manual' } });
  for (let i = 0; i < 2; i++) transaction(db, () => applySchedule(db, activeSession(db), preview(db), `repeat-${i}`));
  assert.equal(queueState(db).rows[0].quantity, 23);
  assert.equal(queueState(db).rows[0].firstNeedDate, '2026-11-17');
  const config = JSON.parse(db.prepare('SELECT routes FROM queue_routes').get().routes);
  config.find(r => r.id === 'need-more-info').name = 'New Need More Info';
  db.prepare('UPDATE queue_routes SET routes=?,version=version+1').run(JSON.stringify(config));
  assert.equal(preview(db).rows[0].routeName, 'Need More Info');
  assert.equal(preview(db, 'replace').rows[0].routeName, 'New Need More Info');
  const sessionId = activeSession(db).id;
  transaction(db, () => applySchedule(db, activeSession(db), preview(db, 'replace'), 'replace'));
  assert.equal(queueState(db).rows[0].quantity, 10);
  assert.equal(activeSession(db).id, sessionId);
  db.exec('DELETE FROM toro_demand');
  transaction(db, () => applySchedule(db, activeSession(db), preview(db, 'replace'), 'empty'));
  assert.equal(queueState(db).rows.length, 0);
});

test('build failures roll back cleared demand and migration preserves active and exported history', t => {
  const { db } = setup(); t.after(() => db.close()); item(db, 'A');
  demand(db, 'A', '1006', '2026-11-18', 10);
  appendDemand(db, activeSession(db), { itemId: 'A', quantity: 3, firstNeedDate: today, source: { kind: 'manual', key: 'm' } });
  const before = queueState(db);
  db.exec("CREATE TRIGGER fail_build BEFORE INSERT ON queue_demands BEGIN SELECT RAISE(ABORT,'Build failed'); END");
  assert.throws(() => transaction(db, () => applySchedule(db, activeSession(db), preview(db, 'replace'), 'failed')), /Build failed/);
  assert.deepEqual(queueState(db), before);
  db.exec('DROP TRIGGER fail_build');
  const routes = activeSession(db).routes;
  db.prepare('INSERT INTO queue_sessions(id,label,active,routes,route_version,created_at) VALUES(?,?,0,?,1,?)').run('old', 'Old queue', routes, today);
  for (const id of ['discard', 'keep']) db.prepare("INSERT INTO queue_rows(id,session_id,route_id,route_name,identity_key,status,data,created_at) VALUES(?,'old','unrouted','UNROUTED',?,'EXPORTED','{}',?)").run(id, id, today);
  db.prepare("INSERT INTO queue_exports(id,session_id,route_id,route_name,type,state,created_at) VALUES('batch','old','unrouted','UNROUTED','MANUAL','OPEN',?)").run(today);
  db.prepare("INSERT INTO queue_export_rows VALUES('batch','keep','keep','{}')").run();
  createQueueSchema(db);
  assert.equal(db.prepare("SELECT count(*) n FROM queue_rows WHERE id='discard'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM queue_rows WHERE id='keep'").get().n, 1);
  assert.deepEqual(queueState(db), before);
});

test('schedule API rejects stale sources, retries idempotently and preserves export/restore through Replace', async t => {
  const { db, app, setToday } = setup(); t.after(() => db.close()); item(db, 'A');
  db.prepare('INSERT OR REPLACE INTO dictionary_entries VALUES(?,?,?)').run('material', 'filmraw', JSON.stringify(['FilmRaw', 'Material', 'V800']));
  db.prepare('INSERT OR REPLACE INTO dictionary_entries VALUES(?,?,?)').run('material', 'lamraw', JSON.stringify(['LamRaw', 'Laminate', '467MP']));
  db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run('A', 'A', 'bom', 'Production', 'Yes');
  for (const [i, name] of ['FilmRaw', 'LamRaw'].entries()) db.prepare('INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES(?,?,?,?)').run('bom', 'r1', String(i), name);
  demand(db, 'A', '1006', '2026-11-18', 10);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const ctx = () => ({ sessionId: activeSession(db).id, sessionVersion: activeSession(db).version });
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  const pre = async (mode = 'append') => { const r = await post('/api/production-queue/schedule/preview', { ...ctx(), mode }); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const body = (p, requestId = randomUUID()) => ({ ...ctx(), requestId, token: p.token, mode: p.mode });
  const datedPreview = await pre(); setToday('2026-11-20');
  assert.equal((await post('/api/production-queue/schedule/apply', body(datedPreview))).status, 409);
  setToday(today);
  for (const sql of ["UPDATE items SET on_hand='1'", "UPDATE toro_demand SET quantity=11", "UPDATE queue_routes SET version=version+1", "UPDATE import_summary SET summary='{}'", "INSERT OR REPLACE INTO dictionary_entries VALUES('color','black','[\"black\",\"TestBlack\"]')"]) {
    const p = await pre(); db.exec(sql);
    assert.equal((await post('/api/production-queue/schedule/apply', body(p))).status, 409);
  }
  let p = await pre(), b = body(p);
  const [first, retry] = await Promise.all([post('/api/production-queue/schedule/apply', b), post('/api/production-queue/schedule/apply', b)]);
  assert.equal(first.status, 200); assert.deepEqual(retry, first);
  assert.equal(queueState(db).rows[0].quantity, 10);
  const prior = p;
  assert.equal((await post('/api/production-queue/schedule/apply', body(prior))).status, 409);
  p = await pre(); assert.equal((await post('/api/production-queue/schedule/apply', body(p))).status, 200);
  assert.equal(queueState(db).rows[0].quantity, 20);
  const row = queueState(db).rows[0];
  const exported = await post('/api/production-exports', { ...ctx(), requestId: randomUUID(), routeId: row.routeId, rows: [{ id: row.id, version: row.version }], type: 'COMBO', input: { sheetCount: 100, length: 26, width: 29 } });
  assert.equal(exported.status, 200);
  const filesBefore = db.prepare('SELECT xlsx,csv FROM queue_exports WHERE id=?').get(exported.data.batchId);
  db.exec('DELETE FROM toro_demand'); p = await pre('replace');
  assert.equal((await post('/api/production-queue/schedule/apply', body(p))).status, 200);
  assert.equal(queueState(db).rows.length, 0);
  assert.deepEqual(db.prepare('SELECT xlsx,csv FROM queue_exports WHERE id=?').get(exported.data.batchId), filesBefore);
  const restored = await post(`/api/production-exports/${exported.data.batchId}/restore`, { ...ctx(), requestId: randomUUID() });
  assert.equal(restored.status, 200); assert.equal(queueState(db).rows[0].quantity, 20);
  assert.equal(db.prepare("SELECT count(*) n FROM queue_demands WHERE row_id=?").get(row.id).n, 2);
});
