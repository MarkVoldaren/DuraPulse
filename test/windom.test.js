import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { salesOrders } from '../server/sales-orders.js';
import { csv } from '../server/dictionaries.js';
import { designate } from '../server/sales-workbench.js';
import { windomPreview, WINDOM, plants } from '../server/windom.js';
import { plantShippingRules } from '../server/plant-shipping.js';
import { forecastShipment } from '../server/toro-sales.js';
import { addDays, businessDay, chicagoDate, formatSalesDate, nextTuesday, parseSalesDate, truckDate } from '../shared/sales-dates.js';

const snapshot = rows => csv([Object.values(salesOrders.columns), ...rows.map(r => Object.keys(salesOrders.columns).map(f => r[f] ?? ''))]);
const line = (id, delivery = '11/30/2026', overrides = {}) => ({ internal_id: id, line_id: '1', name: WINDOM, status: 'Pending Approval', upc_code: '104-part', ship_date: '11/18/2026', delivery_requested: delivery, ship_via: 'UPS Ground', ...overrides });
const previewRow = row => ({ ...row, row_id: Math.random(), original: { ship_date: row.ship_date, ship_via: row.ship_via, toro_prod_line: '' }, proposed: {}, provenance: {} });

test('Juarez picks the earliest eligible Thursday and flags unavoidable late arrivals', () => {
  const rows = ['12/17/2026', '12/18/2026', '11/18/2026'].map((date, i) =>
    previewRow(line(String(i), date, { name: plants.juarez1030.customer })));
  const designate = () => { throw new Error('Unexpected designation lookup'); };
  const preview = windomPreview(rows, '2026-11-18', designate, plants.juarez1030);
  assert.deepEqual(preview.orders.map(order => order.lines[0].proposed.ship_date), ['11/19/2026', '11/26/2026', '11/19/2026']);
  assert.ok(preview.orders.every(order => !order.held && order.lines[0].proposed.ship_via === 'Other'));
  assert.equal(preview.orders[0].warnings.length, 0);
  assert.equal(preview.orders[2].warnings.length, 1);
  assert.equal(windomPreview(rows, '2026-11-19', designate, plants.juarez1030).nextShipment, '11/26/2026');
});

test('Juarez 1029 uses Friday Ground departures and skips the current Friday', () => {
  const plant = plants.juarez1029;
  const rows = ['12/18/2026', '12/21/2026', '11/20/2026'].map((date, i) =>
    previewRow(line(String(i), date, { name: plant.customer })));
  const result = windomPreview(rows, '2026-11-19', designate, plant);
  assert.deepEqual(result.orders.map(order => order.lines[0].proposed.ship_date), ['11/20/2026', '11/27/2026', '11/20/2026']);
  assert.ok(result.orders.every(order => !order.held && order.lines[0].proposed.ship_via === 'UPS Ground' && !order.lines[0].proposed.toro_prod_line));
  assert.match(result.orders[2].warnings[0], /Friday/);
  assert.equal(result.summary.ups, 3);
  assert.equal(windomPreview(rows, '2026-11-20', designate, plant).nextShipment, '11/27/2026');
});

for (const plant of [plants.plymouth, plants.intimidator]) test(`${plant.name} ships Friday by UPS Ground with Monday arrival and no designation lookup`, () => {
  const order = (id, date) => line(id, date, { name: plant === plants.intimidator ? 'Toro Company : The Toro Company - 34 (Intimidator)' : plant.customer });
  const rows = [order('monday', '11/23/2026'), order('later', '12/1/2026'), order('too-soon', '11/20/2026'), line('windom')];
  const result = windomPreview(rows.map(previewRow), '2026-11-20', () => { throw new Error('Unexpected designation lookup'); }, plant);
  assert.equal(result.nextShipment, '11/20/2026');
  assert.equal(result.summary.truck, 0);
  assert.equal(result.summary.ups, 2);
  assert.deepEqual(result.orders[0].lines[0].proposed, { toro_prod_line: '', ship_date: '11/20/2026', ship_via: 'UPS Ground' });
  assert.equal(result.orders[1].lines[0].proposed.ship_date, '11/27/2026');
  assert.equal(result.orders[2].held, true);
});

test('Plymouth accepts a saved manual date during review and warns about late arrival', () => {
  const row = previewRow(line('override', '11/20/2026', { name: plants.plymouth.customer }));
  row.provenance.ship_date = 'manual';
  row.proposed.ship_date = row.ship_date = '11/23/2026';
  const preview = () => windomPreview([row], '2026-11-20', designate, plants.plymouth).orders[0];
  assert.equal(preview().held, false);
  assert.equal(preview().lines[0].proposed.ship_date, '11/23/2026');
  assert.equal(preview().lines[0].manualShipDate, true);
  assert.match(preview().warnings[0], /after the requested date/);
  row.proposed.ship_date = '11/19/2026';
  assert.equal(preview().held, true);
});

test('Tomah uses Monday trucks, one-day UPS, and reports unknowns without a hold', () => {
  const tomah = (id, date, upc = 'part') => line(id, date, { name: plants.tomah.customer, upc_code: upc });
  const rows = [tomah('truck', '11/24/2026'), tomah('ground', '11/23/2026'),
    tomah('unknown', '11/24/2026', 'missing'), tomah('late', '11/20/2026'),
    tomah('past', '11/19/2026'), tomah('past-weekend', '11/15/2026'), line('windom')];
  const result = windomPreview(rows.map(previewRow), '2026-11-20', designate, plants.tomah, { tomah: new Map([['part', ['part', 'BN2']]]) });
  const find = id => result.orders.find(order => order.internalId === id);
  assert.deepEqual(find('truck').lines[0].proposed, { toro_prod_line: 'B2', ship_date: '11/23/2026', ship_via: 'XPO - 3rd Party Billing' });
  assert.equal(find('ground').lines[0].proposed.ship_via, 'UPS Ground');
  assert.equal(find('ground').lines[0].proposed.ship_date, '11/20/2026');
  assert.equal(find('late').held, true);
  assert.equal(find('late').lines[0].proposed.ship_via, 'UPS Ground');
  for (const id of ['past', 'past-weekend']) {
    assert.equal(find(id).held, false);
    assert.equal(find(id).lines[0].proposed.ship_date, '11/20/2026');
    assert.equal(find(id).lines[0].proposed.ship_via, 'UPS Ground');
  }
  assert.equal(find('unknown').held, false);
  assert.equal(result.summary.unknown, 1);
  assert.equal(find('windom'), undefined);
});

test('Exmark uses its dictionary, Wednesday trucks and two-day UPS Ground', () => {
  const exmark = (id, date, overrides = {}) => line(id, date, { name: plants.exmark.customer, upc_code: 'part', ...overrides });
  const rows = [exmark('truck', '11/26/2026'), exmark('ground', '11/23/2026'),
    exmark('urgent', '11/20/2026'), exmark('urgent', '11/26/2026', { line_id: '2' }),
    exmark('late', '11/19/2026'), exmark('unknown', '11/26/2026', { upc_code: 'missing' }), line('windom')];
  const result = windomPreview(rows.map(previewRow), '2026-11-19', designate, plants.exmark, { exmark: new Map([['part', ['part', '', '1', 'Assembly']]]) });
  const find = id => result.orders.find(order => order.internalId === id);
  assert.deepEqual(find('truck').lines[0].proposed, { toro_prod_line: 'L1 Assembly', ship_date: '11/25/2026', ship_via: 'SAIA - 3rd Party Billing' });
  assert.equal(find('ground').lines[0].proposed.ship_via, 'UPS Ground');
  assert.equal(find('ground').lines[0].proposed.ship_date, '11/19/2026');
  assert.ok(find('urgent').lines.every(row => row.proposed.ship_via === 'UPS Ground'));
  assert.deepEqual(find('urgent').lines.map(row => row.proposed.ship_date), ['11/18/2026', '11/24/2026']);
  assert.equal(find('urgent').held, true);
  assert.equal(find('late').held, true);
  assert.equal(find('unknown').held, false);
  assert.match(find('unknown').lines[0].proposed.toro_prod_line, /UNKNOWN/);
  assert.equal(result.summary.unknown, 1);
  assert.equal(find('windom'), undefined);
});

test('Windom business-day calendar covers every weekday, Tuesday cutoff, early boundaries and years', () => {
  assert.equal(chicagoDate(new Date('2026-11-20T04:00:00Z')), '2026-11-19');
  assert.equal(parseSalesDate('2/30/2026'), null);
  assert.equal(parseSalesDate('2026-02-29'), null);
  assert.equal(formatSalesDate(parseSalesDate('2028-02-29')), '2/29/2028');
  for (let day = 0; day < 7; day++) {
    const today = addDays(parseSalesDate('11/16/2026'), day);
    const tue = nextTuesday(today);
    assert.equal(tue.getUTCDay(), 2);
    assert.ok(tue > today && tue <= addDays(today, 7));
    for (let offset = 0; offset <= 30; offset++) {
      const delivery = addDays(today, offset), ship = truckDate(delivery, today);
      if (ship) {
        assert.ok(ship >= tue); assert.equal(ship.getUTCDay(), 2);
        const arrival = businessDay(ship, 1);
        assert.ok(arrival <= delivery);
        let limit = arrival; for (let i = 0; i < 5; i++) limit = businessDay(limit, 1);
        assert.ok(delivery <= limit);
      }
    }
  }
  const today = parseSalesDate('11/19/2026');
  for (const [delivery, expected] of [['11/23/2026', null], ['11/24/2026', null], ['11/25/2026', '11/24/2026'], ['11/30/2026', '11/24/2026'], ['12/1/2026', '11/24/2026'], ['12/2/2026', '12/1/2026']]) {
    assert.equal(truckDate(parseSalesDate(delivery), today)?.toISOString() ?? null, expected ? parseSalesDate(expected).toISOString() : null);
  }
  assert.equal(formatSalesDate(nextTuesday(parseSalesDate('12/29/2026'))), '1/5/2027');
  assert.equal(formatSalesDate(businessDay(parseSalesDate('11/23/2026'), -1)), '11/20/2026');
  // Five business days after Wednesday is the next Wednesday; a Thursday is six.
  let five = parseSalesDate('11/25/2026'); for (let i = 0; i < 5; i++) five = businessDay(five, 1);
  assert.equal(formatSalesDate(five), '12/2/2026');
});

test('Windom whole-order decisions, scope, manual designation and review holds', () => {
  const rows = [line('truck'), line('truck', '12/10/2026', { line_id: '2' }), line('ups', '11/23/2026'), line('ups', '12/10/2026', { line_id: '2' }),
    line('blank', ''), line('weekend', '11/28/2026'), line('past', '11/19/2026'), line('today', '11/20/2026'), line('unknown', '11/30/2026', { upc_code: '122-part' }),
    line('duplicate'), line('duplicate', '11/30/2026'), line('missing', '11/30/2026', { line_id: '' }),
    line('other', '11/30/2026', { name: WINDOM + ' ' }), line('status', '11/30/2026', { status: 'Pending Fulfillment' }),
    line('mixed'), line('mixed', '11/30/2026', { line_id: '2', status: 'Pending Fulfillment' })].map(previewRow);
  const p = windomPreview(rows, '2026-11-19', designate), find = id => p.orders.find(o => o.internalId === id);
  assert.equal(find('other'), undefined); assert.equal(find('status'), undefined);
  assert.equal(find('truck').method, 'Truck'); assert.equal(find('truck').held, false);
  assert.deepEqual(find('truck').lines.map(r => r.proposed.ship_date), ['11/24/2026', '12/8/2026']);
  assert.equal(find('ups').method, 'UPS');
  assert.deepEqual(find('ups').lines.map(r => r.proposed.ship_date), ['11/20/2026', '12/9/2026']);
  for (const id of ['blank', 'weekend', 'past', 'unknown', 'duplicate', 'missing', 'mixed']) assert.equal(find(id).held, true, id);
  assert.equal(find('today').held, false); assert.equal(find('today').lines[0].proposed.ship_date, '11/19/2026');
  const corrected = previewRow(line('manual', '11/30/2026', { upc_code: '122-part' }));
  corrected.proposed = { toro_prod_line: 'Manual LC special', ship_date: '12/1/2026', ship_via: 'FedEx' };
  corrected.provenance = { toro_prod_line: 'manual', ship_date: 'manual', ship_via: 'manual' };
  Object.assign(corrected, corrected.proposed);
  const manual = windomPreview([corrected], '2026-11-19', designate).orders[0];
  assert.equal(manual.held, false); assert.equal(manual.lines[0].proposed.toro_prod_line, 'Manual LC special');
  assert.deepEqual(manual.lines[0].proposed, corrected.proposed);
  corrected.delivery_requested = '';
  const second = previewRow(line('manual', '12/10/2026', { line_id: '2' }));
  const resolved = windomPreview([corrected, second], '2026-11-19', designate).orders[0];
  assert.equal(resolved.held, false);
  assert.match(resolved.warnings.join(' '), /missing or invalid Delivery Requested/);
  assert.equal(resolved.lines[1].proposed.ship_via, 'FedEx');
  second.ship_via = second.proposed.ship_via = 'UPS Ground';
  second.provenance.ship_via = 'manual';
  assert.match(windomPreview([corrected, second], '2026-11-19', designate).orders[0].reasons.join(' '), /Conflicting manual Ship Via/);
});

async function start(db, t, clock) {
  const server = createApp(db, { salesClock: clock }).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/sales-orders`;
  return {
    origin: new URL(base).origin,
    get: async path => (await fetch(base + path)).json(),
    text: async path => (await fetch(base + path)).text(),
    post: (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    upload: content => { const data = new FormData(); data.set('salesOrders', new Blob([content]), 'sales.csv'); return fetch(base + '/import', { method: 'POST', body: data }); },
  };
}

test('saving an imported Ship Date as manual resolves a Plymouth hold and schedules the other lines', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const app = await start(db, t, () => new Date('2026-12-07T16:00:00Z'));
  const common = { name: plants.plymouth.customer, ship_date: '12/7/2026' };
  assert.equal((await app.upload(snapshot([
    line('plymouth', '12/11/2026', common),
    line('plymouth', '12/21/2026', { ...common, line_id: '2' }),
  ]))).status, 200);
  const queue = await app.get('/queue');
  const body = { revision: queue.revision };
  const preview = async () => (await app.post('/plymouth/preview', body)).json();
  const save = value => app.post('/draft', { ...body, rowId: queue.rows[0].row_id, field: 'ship_date', value });
  assert.match((await preview()).orders[0].reasons.join(' '), /Line 1: no Friday UPS Ground shipment/);

  assert.equal((await save(common.ship_date)).status, 200);
  const resolved = await preview();
  assert.equal(resolved.orders[0].held, false);
  assert.equal(resolved.orders[0].lines[0].manualShipDate, true);
  assert.equal((await app.post('/plymouth/apply', { ...body, token: resolved.token })).status, 200);
  const { rows } = await app.get('/queue');
  assert.deepEqual(rows.map(row => [row.ship_date, row.provenance.ship_date, row.changed]), [
    ['12/7/2026', 'manual', false], ['12/18/2026', 'plymouth', true],
  ]);

  assert.equal((await save(null)).status, 200);
  assert.equal((await preview()).orders[0].held, true);
});

test('plant shipping dictionary edits persist and invalidate affected sales previews and exports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plant-shipping-'));
  const path = join(dir, 'sales.sqlite');
  const db = openDatabase(path);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const app = await start(db, t, () => new Date('2026-11-19T16:00:00Z'));
  const url = `${app.origin}/api/dictionaries/plant-shipping`;
  const { rows: rules } = await (await fetch(url)).json();
  assert.equal(rules.length, 7);
  const plymouth = rules.find(rule => rule.key === 'plymouth');
  assert.deepEqual([plymouth.day, plymouth.transitDays, plymouth.earlyDays, plymouth.upsDays, plymouth.allowSameDay], [5, 1, 5, null, true]);
  const save = rule => fetch(`${url}/entry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rule) });
  assert.equal((await save({ ...plymouth, day: 0 })).status, 400);
  assert.equal((await app.upload(snapshot([
    line('weekly', '11/25/2026', { name: plants.plymouth.customer }),
    line('manual', '11/25/2026', { name: plants.plymouth.customer }),
  ]))).status, 200);
  const queue = await app.get('/queue');
  const body = { revision: queue.revision };
  const preview = async () => (await app.post('/plymouth/preview', body)).json();
  const apply = token => app.post('/plymouth/apply', { ...body, token });
  assert.equal((await app.post('/draft', { ...body, rowId: queue.rows[1].row_id, field: 'ship_date', value: '11/24/2026' })).status, 200);
  const before = await preview();
  assert.equal(before.orders[0].lines[0].proposed.ship_date, '11/20/2026');
  assert.equal((await apply(before.token)).status, 200);
  const stale = await preview();
  assert.equal((await save({ ...plymouth, day: 1, transitDays: 2, earlyDays: 0 })).status, 200);
  assert.equal((await save(plymouth)).status, 409);
  assert.equal((await apply(stale.token)).status, 409);
  assert.equal((await app.get('/queue')).exportCount, 0);

  const updated = await preview();
  assert.equal(updated.departureDay, 'Monday');
  assert.deepEqual(updated.orders.map(order => order.lines[0].proposed.ship_date), ['11/23/2026', '11/24/2026']);
  assert.equal((await apply(updated.token)).status, 200);
  const reopened = openDatabase(path);
  try {
    const saved = plantShippingRules(reopened);
    assert.equal(saved.plymouth.version, 1);
    assert.equal(forecastShipment('1105', '2026-11-25', '2026-11-19', { rules: saved }).date, '2026-11-23');
  } finally { reopened.close(); }
});

test('Windom API preview/apply is atomic, persistent, revision bound, and holds block line export', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'windom-')); const path = join(dir, 'sales.sqlite');
  const db = openDatabase(path); t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  let now = new Date('2026-11-19T16:00:00Z'); const app = await start(db, t, () => now);
  const rows = [line('truck'), line('truck', '12/10/2026', { line_id: '2', upc_code: '105-part' }), line('hold', '11/30/2026', { upc_code: '122-part' }),
    line('other', '11/30/2026', { name: 'Other', toro_prod_line: 'Original' }),
    ...Array.from({ length: 65 }, (_, i) => line(`page-${i}`))];
  assert.equal((await app.upload(snapshot(rows))).status, 200);
  let queue = await app.get('/queue'); const rev = queue.revision;
  const body = { revision: rev };
  const edit = (row, field, value) => app.post('/draft', { ...body, rowId: row.row_id, field, value });
  const preview = async () => (await app.post('/windom/preview', body)).json();
  let p = await preview(); assert.equal(p.summary.lines, 68); assert.equal(p.summary.held, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM sales_drafts').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM windom_orders').get().n, 0); // preview is read-only
  await edit(queue.rows[2], 'ship_via', 'FedEx');
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 409);
  p = await preview(); now = new Date('2026-11-20T16:00:00Z');
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 409);
  now = new Date('2026-11-19T16:00:00Z');
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token + 'bad' })).status, 409);
  db.exec("CREATE TRIGGER fail_windom BEFORE INSERT ON windom_orders BEGIN SELECT RAISE(ABORT, 'Forced Windom write failure'); END");
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 500);
  assert.equal(db.prepare('SELECT count(*) n FROM sales_drafts').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM windom_orders').get().n, 0);
  db.exec('DROP TRIGGER fail_windom');
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 200);
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 409);
  queue = await app.get('/queue');
  assert.equal(queue.rows[2].ship_via, 'FedEx'); assert.equal(queue.rows[2].review.status, 'held');
  assert.equal(queue.rows[0].provenance.ship_date, 'windom');
  const download = parse(await app.text('/export/lines'));
  assert.deepEqual(download[0], ['Internal ID', 'Line ID', 'Item', 'Toro Prod Line #', 'Ship Date']);
  assert.equal(parse(await app.text('/export/headers')).some(r => r[0] === 'hold'), false);
  assert.equal(download.filter(r => r[0] === 'truck').length, 2);
  assert.equal(download.some(r => r[0] === 'hold' || r[0] === 'other'), false);
  assert.equal(queue.exportCount, 67);
  const reopened = openDatabase(path); createApp(reopened);
  assert.equal(reopened.prepare("SELECT status FROM windom_orders WHERE internal_id='hold'").get().status, 'held'); reopened.close();
  await edit(queue.rows[0], 'ship_date', '12/1/2026');
  queue = await app.get('/queue'); assert.equal(queue.rows[0].review.status, 'review');
  assert.equal(parse(await app.text('/export/lines')).some(r => r[0] === 'truck'), false);
  assert.equal(parse(await app.text('/export/headers')).some(r => r[0] === 'truck'), false);
  const manual = 'Manual, "Special"\nDock';
  await edit(queue.rows[2], 'toro_prod_line', manual);
  await edit(queue.rows[2], 'ship_date', '12/1/2026');
  await edit(queue.rows[2], 'ship_via', 'FedEx');
  p = await preview(); assert.equal(p.orders.find(o => o.internalId === 'hold').held, false);
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 200);
  assert.equal(parse(await app.text('/export/lines')).find(r => r[0] === 'hold')[3], manual);
  queue = await app.get('/queue'); assert.equal(queue.rows[2].provenance.toro_prod_line, 'manual');
  assert.equal(queue.rows[2].ship_date, '12/1/2026');
  assert.equal(queue.rows[2].ship_via, 'FedEx');
  assert.equal(queue.rows[2].provenance.ship_date, 'manual');
  assert.equal(queue.rows[2].provenance.ship_via, 'manual');
  await edit(queue.rows[0], 'ship_via', 'UPS Ground'); // hidden-line carrier conflict
  queue = await app.get('/queue'); assert.equal(queue.rows[1].conflict, true);
  assert.equal((await edit(queue.rows[0], 'ship_date', '2/30/2026')).status, 400);
  assert.equal((await app.post('/windom/preview', body, { Origin: 'https://example.com' })).status, 403);
  const before = db.prepare('SELECT * FROM windom_orders').all();
  assert.equal((await app.upload('bad\nfile')).status, 400); assert.deepEqual(db.prepare('SELECT * FROM windom_orders').all(), before);
  db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON sales_orders BEGIN SELECT RAISE(ABORT, 'Forced import failure'); END");
  assert.equal((await app.upload(snapshot(rows))).status, 500); assert.deepEqual(db.prepare('SELECT * FROM windom_orders').all(), before);
  db.exec('DROP TRIGGER fail_import');
  const snapshotBeforeReset = db.prepare('SELECT * FROM sales_orders ORDER BY row_id').all();
  assert.equal((await app.post('/reset', body, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await app.post('/reset', body)).status, 200);
  const refreshed = await app.get('/queue');
  assert.notEqual(refreshed.revision, rev);
  assert.equal(refreshed.exportCount, 0);
  assert.ok(refreshed.rows.every(row => !row.review && !row.changed));
  assert.deepEqual(db.prepare('SELECT * FROM sales_orders ORDER BY row_id').all(), snapshotBeforeReset);
  assert.equal((await edit(queue.rows[0], 'ship_via', 'FedEx')).status, 409);
  assert.equal((await app.upload(snapshot(rows))).status, 200);
  assert.equal(db.prepare('SELECT count(*) n FROM windom_orders').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM sales_drafts').get().n, 0);
  assert.equal((await app.post('/windom/apply', { ...body, token: p.token })).status, 409);
});

test('legacy sales schema migrates without treating header designations as line proposals', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  db.exec("CREATE TABLE sales_orders (row_id INTEGER PRIMARY KEY, internal_id TEXT, toro_line_number TEXT) STRICT; INSERT INTO sales_orders VALUES (1, 'old', 'Legacy Header'); CREATE TABLE sales_drafts (row_id INTEGER, field TEXT, value TEXT, PRIMARY KEY(row_id,field)) STRICT; INSERT INTO sales_drafts VALUES (1, 'toro_line_number', 'Legacy draft')");
  const app = await start(db, t, () => new Date('2026-11-19T16:00:00Z'));
  const q = await app.get('/queue');
  assert.equal(q.rows.length, 1); assert.equal(q.rows[0].toro_line_number, 'Legacy draft');
  assert.equal(q.rows[0].toro_prod_line, null); assert.equal(q.rows[0].changed, false);
  assert.equal(q.formatVersion, 0);
  assert.equal((await app.post('/windom/preview', { revision: q.revision })).status, 409);
  assert.equal((await app.upload(snapshot([line('new')]))).status, 200);
  assert.equal((await app.get('/queue')).formatVersion, 2);
});
