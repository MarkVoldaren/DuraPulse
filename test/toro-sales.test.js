import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../server/database.js';
import { createForecastSchema } from '../server/toro-database.js';
import { forecastShipment, readToroSales } from '../server/toro-sales.js';
import { bucketSales, forecastWeekRange, mondaysInMonth, salesForecastRange, salesPeriodCsv } from '../shared/toro-sales.js';
import { createApp } from '../server/app.js';
import { replaceDictionary } from '../server/dictionaries.js';
import { plants } from '../server/windom.js';

test('construction revenue ranks the top ten mapped BOM stacks and honors outsourced Art Memo', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createApp(db, { serveStatic: false });
  const entries = [['FilmRaw', 'Material', 'V800'], ['FilmAlias', 'Material', 'v800'], ['LamRaw', 'Laminate', '467MP']];
  db.exec(`INSERT INTO items(item_id,item_name,upc_code,base_price,art_memo,outsourced) VALUES
      ('1','Ready','A','20',NULL,'Yes'), ('2','Same stack','B','5',NULL,NULL),
      ('3','Vendor part','C','50','Send to vendor - outsourced',NULL),
      ('4','Ambiguous','D','10',NULL,NULL);
    INSERT INTO bom_connectors(item_id,bom_id,master_default) VALUES
      ('1','ready','Yes'), ('2','same','Yes'), ('3','vendor','Yes'), ('4','one','No'), ('4','two','No');
    INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES
      ('ready','r1','film','FilmRaw'), ('ready','r1','lam','LamRaw'),
      ('same','r1','film','FilmAlias'), ('same','r1','lam','LamRaw'), ('vendor','r1','film','FilmRaw');
    INSERT INTO toro_demand VALUES ('A','1002','2027-01-04',3), ('B','1002','2027-01-04',2),
      ('C','1002','2027-01-04',1), ('D','1002','2027-01-04',100);
    INSERT INTO sales_orders_status VALUES (1,'2026-12-01T12:00:00Z',1)`);
  db.prepare(`INSERT INTO sales_orders (name,item,upc_code,quantity,quantity_fulfilled_received,status,delivery_requested)
    VALUES (?, 'Ready', 'A', '2', '1', 'Pending Fulfillment', '1/4/2027')`).run(plants.windom.customer);
  const item = db.prepare('INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES (?,?,?,?)');
  const bom = db.prepare('INSERT INTO bom_connectors(item_id,bom_id) VALUES (?,?)');
  const component = db.prepare("INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES (?,'r1','film',?)");
  const demand = db.prepare("INSERT INTO toro_demand VALUES (?,'1002','2027-01-04',?)");
  for (let rank = 1; rank <= 10; rank++) {
    const code = `film-${rank}`;
    entries.push([code, 'Material', `Film ${rank}`]);
    item.run(code, code, code, '1');
    bom.run(code, code);
    component.run(code, code);
    demand.run(code, rank);
  }
  replaceDictionary(db, 'material', entries);
  const result = readToroSales(db, {}, new Date('2026-12-01T18:00:00Z'));
  assert.equal(result.constructions.length, 10);
  assert.deepEqual(result.constructions.map(row => [row.label, row.revenue, row.orderRevenue]), [
    ['V800 | Laminate: 467MP', 90, 20], ['OUTSOURCED', 50, 0],
    ...[10, 9, 8, 7, 6, 5, 4, 3].map(rank => [`Film ${rank}`, rank, 0])
  ]);
  assert.equal(result.totals.revenue, 1195);
});

test('monthly targets count all Mondays, including when only part of a month is visible', () => {
  assert.equal(mondaysInMonth('2027-01'), 4);
  assert.equal(mondaysInMonth('2027-03'), 5);
  assert.equal(mondaysInMonth('2028-02'), 4);
  assert.equal(mondaysInMonth('2027-13'), 0);
  assert.equal(mondaysInMonth('2027-1'), 0);
});

test('monthly revenue targets persist across restarts and can be updated or removed independently', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'toro-targets-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'targets.sqlite');
  async function withServer(run) {
    const db = openDatabase(path);
    const server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      await run(`http://127.0.0.1:${server.address().port}/api/toro-sales/targets`);
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      db.close();
    }
  }
  const put = (url, month, cents) => fetch(`${url}/${month}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cents })
  });
  await withServer(async url => {
    assert.equal((await put(url, '2027-01', 80_000_000)).status, 200);
    assert.equal((await put(url, '2027-03', 90_000_000)).status, 200);
    assert.equal((await put(url, '2027-03', 100_000_000)).status, 200);
    assert.equal((await put(url, '2027-03', 20.5)).status, 400);
    assert.equal((await put(url, '2027-13', 100)).status, 400);
  });
  await withServer(async url => {
    assert.deepEqual(await (await fetch(url)).json(), [
      { month: '2027-01', cents: 80_000_000 }, { month: '2027-03', cents: 100_000_000 }
    ]);
    assert.equal((await put(url, '2027-01', null)).status, 200);
    assert.deepEqual(await (await fetch(url)).json(), [{ month: '2027-03', cents: 100_000_000 }]);
  });
});

test('executive forecast horizons include partial weeks and a rolling year of twelve or thirteen months', () => {
  const today = '2026-12-08';
  const four = salesForecastRange(today, '4');
  const twelve = salesForecastRange(today, '12');
  assert.deepEqual(four, { start: today, end: '2027-01-03' });
  assert.deepEqual(twelve, { start: today, end: '2027-02-28' });
  assert.equal(bucketSales([], 'weekly', four).length, 4);
  assert.equal(bucketSales([], 'weekly', twelve).length, 12);

  const year = salesForecastRange(today, 'year');
  assert.deepEqual(year, { start: today, end: '2027-12-07' });
  const months = bucketSales([{ date: '2027-06-02', revenue: 40, quantity: 2, unpricedQuantity: 0 }], 'monthly', year);
  assert.equal(months.length, 13);
  assert.equal(months[0].date, '2026-12');
  assert.equal(months[6].revenue, 40);
  assert.equal(months.at(-1).date, '2027-12');

  const monthStart = salesForecastRange('2026-12-01', 'year');
  assert.deepEqual(monthStart, { start: '2026-12-01', end: '2027-11-30' });
  assert.equal(bucketSales([], 'monthly', monthStart).length, 12);
  assert.deepEqual(salesForecastRange('2028-02-29', 'year'), { start: '2028-02-29', end: '2029-02-28' });
});

test('weekly drilldown preserves partial-week filters and the selected date basis', t => {
  assert.deepEqual(forecastWeekRange('2026-12-28'), { start: '2026-12-28', end: '2027-01-03' });
  const range = forecastWeekRange('2026-12-28', { start: '2026-12-30', end: '2027-01-01' });
  assert.deepEqual(range, { start: '2026-12-30', end: '2027-01-01' });
  const db = openDatabase(':memory:'); t.after(() => db.close()); createForecastSchema(db);
  db.exec("INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES('1','Part A','A','2'),('2','Part B','B',NULL); INSERT INTO toro_demand VALUES('A','1002','2026-12-30',10),('A','1002','2027-01-01',5),('B','1002','2027-01-01',3),('A','1027','2027-01-01',20),('A','1002','2027-01-04',100)");
  const now = new Date('2026-11-19T18:00:00Z');
  for (const useShipDates of ['false', 'true']) {
    const filters = { plant: '1002', useShipDates };
    const overview = readToroSales(db, filters, now);
    for (const week of bucketSales(overview.daily, 'weekly')) {
      const detail = readToroSales(db, { ...filters, ...forecastWeekRange(week.date, overview.range) }, now);
      assert.equal(detail.skus.reduce((sum, p) => sum + p.quantity, 0), week.quantity);
      assert.equal(detail.totals.revenue, week.revenue);
    }
  }
  const partial = readToroSales(db, { plant: '1002', ...range }, now);
  assert.equal(partial.skus.find(p => p.sku === 'A').quantity, 15);
  assert.equal(partial.skus.find(p => p.sku === 'B').quantity, 3);
});

test('forecast uses workbench shipping calendars for the actual Toro plant IDs', () => {
  const today = '2026-11-19';
  for (const [plant, delivery, expected] of [
    ['1002', '2026-11-30', '2026-11-24'],
    ['1027', '2026-11-26', '2026-11-25'],
    ['1027', '2026-11-23', '2026-11-19'],
    ['1006', '2026-11-24', '2026-11-23'],
    ['1006', '2026-11-18', '2026-11-19'],
    ['1105', '2026-11-23', '2026-11-20'],
    ['1034', '2026-11-23', '2026-11-20'],
    ['1030', '2026-12-18', '2026-11-26'],
    ['1029', '2026-12-21', '2026-11-27'],
  ]) assert.equal(forecastShipment(plant, delivery, today).date, expected, `${plant} ${delivery}`);
  assert.equal(forecastShipment('1105', '2026-11-20', today).date, null);
  assert.equal(forecastShipment('1002', '2026-11-21', today).date, null);
  assert.match(forecastShipment('9999', '2026-11-30', today).reasons[0], /No shipping rule/);
  assert.equal(forecastShipment('1002', '2026-11-30', '2026-11-24').date, '2026-11-27');
});

test('ship date aggregation and filtering move revenue across year boundaries without mutating demand', t => {
  const db = openDatabase(':memory:'); t.after(() => db.close()); createForecastSchema(db);
  db.exec("INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES('1','Part A','A','2'); INSERT INTO toro_demand VALUES('A','1002','2027-01-01',10),('A','1002','2026-11-21',5),('A','9999','2027-01-01',3)");
  const now = new Date('2026-11-19T18:00:00Z');
  const result = readToroSales(db, { useShipDates: 'true' }, now);
  assert.deepEqual(result.daily.map(row => [row.date, row.quantity]), [
    ['2026-11-19', 5], ['2026-12-29', 10], ['2027-01-01', 3],
  ]);
  assert.equal(result.totals.revenue, 36);
  assert.equal(result.unscheduledQuantity, 0);
  assert.deepEqual(result.shippingIssues.map(issue => [issue.plant, issue.shipDate]), [
    ['1002', '2026-11-19'], ['9999', '2027-01-01'],
  ]);
  assert.equal(bucketSales(result.daily, 'yearly')[0].date, '2026');
  assert.equal(readToroSales(db, { useShipDates: 'true', start: '2026-12-29', end: '2026-12-29' }, now).totals.revenue, 20);
  const afterNewYear = readToroSales(db, { useShipDates: 'true', start: '2027-01-01' }, now);
  assert.equal(afterNewYear.totals.revenue, 6);
  assert.deepEqual(afterNewYear.shippingIssues.map(issue => issue.plant), ['9999']);
  const delivery = readToroSales(db, {}, now);
  assert.equal(delivery.totals.quantity, 18);
  assert.ok(delivery.daily.some(r => r.date === '2027-01-01'));
  assert.equal(db.prepare('SELECT sum(quantity) AS n FROM toro_demand').get().n, 18);
});

test('Toro revenue prices each demand once and exposes missing/ambiguous prices', t => {
  const db = openDatabase(':memory:'); t.after(() => db.close()); createForecastSchema(db);
  const item = db.prepare('INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES(?,?,?,?)');
  for (const values of [['1', 'Part A', '001', '$1,200.50'], ['2', '002', '', '2.25'], ['3', 'Free', '003', '0'], ['4', 'Bad', '004', 'abc'], ['5', 'Duplicate A', '005', '10'], ['6', 'Duplicate B', '005', '20'], ['7', '001', 'Other', '999']]) item.run(...values);
  const demand = db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)');
  for (const values of [['001', 'A', '2026-12-31', 2], ['001', 'B', '2027-01-01', 3], ['002', 'A', '2027-01-04', 4], ['003', 'A', '2027-01-04', 5], ['004', 'A', '2027-01-04', 6], ['005', 'A', '2027-01-04', 7], ['006', 'A', '2027-01-04', 8]]) demand.run(...values);
  const now = new Date('2026-12-01T18:00:00Z');
  const result = readToroSales(db, {}, now);
  assert.equal(result.totals.revenue, 6011.5);
  assert.equal(result.totals.quantity, 35);
  assert.equal(result.totals.unpricedQuantity, 21);
  assert.equal(result.skus.find(s => s.sku === '005').status, 'Ambiguous part match');
  assert.equal(result.skus.find(s => s.sku === '003').basePrice, 0);
  assert.equal(readToroSales(db, { plant: 'B' }, now).totals.revenue, 3601.5);
  assert.equal(readToroSales(db, { start: '2027-01-01', end: '2027-01-01', search: 'part a' }, now).totals.quantity, 3);
  const weekly = bucketSales(result.daily, 'weekly');
  assert.equal(weekly[0].date, '2026-12-28');
  assert.equal(weekly[0].revenue, 6002.5);
  const yearly = bucketSales(result.daily, 'yearly');
  assert.equal(yearly[0].revenue, 2401);
  assert.equal(yearly[1].revenue, 3610.5);
  for (const p of ['daily', 'weekly', 'monthly', 'yearly']) assert.equal(bucketSales(result.daily, p).reduce((s, r) => s + r.revenue, 0), result.totals.revenue);
  assert.equal(bucketSales(result.daily, 'daily').find(r => r.date === '2027-01-02').quantity, 0);
  assert.throws(() => readToroSales(db, { start: '2027-02-30' }), /valid/);
  assert.throws(() => readToroSales(db, { start: '2027-02-01', end: '2026-01-01' }), /Start date/);
});

test('Toro revenue accepts leading-decimal Base Prices for forecast demand and open orders', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createApp(db, { serveStatic: false });
  const item = db.prepare('INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES(?,?,?,?)');
  const demand = db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)');
  const invalidPrices = [['BLANK', ' '], ['DOT', '.'], ['COMMA', '1,23'], ['OVERFLOW', '9'.repeat(309)]];
  for (const [sku, price] of [['FORECAST', '.0778'], ['ORDER', '$.0125'], ...invalidPrices]) {
    item.run(sku, sku, sku, price);
    if (sku !== 'ORDER') demand.run(sku, '1002', '2027-01-04', sku === 'FORECAST' ? 10_000 : 1);
  }
  db.prepare(`INSERT INTO sales_orders
    (name, item, upc_code, quantity, quantity_fulfilled_received, status, delivery_requested)
    VALUES (?, 'ORDER', 'ORDER', '105', '5', 'Pending Fulfillment', '1/4/2027')`).run(plants.windom.customer);
  db.exec("INSERT INTO sales_orders_status VALUES (1,'2026-12-01T12:00:00Z',1)");

  const result = readToroSales(db, {}, new Date('2026-12-01T18:00:00Z'));
  const bySku = new Map(result.skus.map(row => [row.sku, row]));
  const { revenue, ...quantities } = result.totals;
  assert.equal(revenue.toFixed(2), '779.25');
  assert.deepEqual(quantities, { quantity: 10_104, pricedQuantity: 10_100, unpricedQuantity: 4 });
  assert.equal(bySku.get('FORECAST').basePrice, 0.0778);
  assert.equal(bySku.get('ORDER').basePrice, 0.0125);
  for (const [sku] of invalidPrices) {
    assert.equal(bySku.get(sku).status, 'Missing / invalid Base Price');
    assert.equal(bySku.get(sku).basePrice, null);
  }
});

test('sales endpoint supports empty data and rejects invalid date filters', async t => {
  const db = openDatabase(':memory:');
  const server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); db.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/toro-sales`;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.daily, []);
  assert.equal(data.salesOrdersImportedAt, null);
  assert.equal((await fetch(`${url}?start=invalid`)).status, 400);
});

test('Large Units use a global per-item price list and reset exclusions for either new import', async t => {
  const db = openDatabase(':memory:');
  const server = createApp(db, { serveStatic: false }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); db.close(); });
  db.exec(`INSERT INTO items(item_id,item_name,upc_code,base_price,description) VALUES
      ('large','Large item','L','$10.25','Toro control panel'),('edge','At cutoff','E','10',NULL),
      ('unknown','Unpriced','U','bad',NULL),('other','Other plant','O','15',NULL);
    INSERT INTO toro_demand VALUES ('L','1002','2099-01-08',2),('E','1002','2099-01-08',3),
      ('U','1002','2099-01-08',1),('O','9999','2099-01-15',1);
    INSERT INTO toro_import_status VALUES (1,'2026-12-01T12:00:00Z',4,4);
    INSERT INTO sales_orders_status VALUES (1,'2026-12-01T13:00:00Z',2)`);
  db.prepare(`INSERT INTO sales_orders (name,item,quantity,quantity_fulfilled_received,status,delivery_requested)
    VALUES (?, 'Large item', '4', '0', 'Pending Fulfillment', '2099-01-08'),
      (?, 'Large item', '4', '0', 'Pending Fulfillment', 'bad date')`).run(plants.windom.customer, plants.windom.customer);

  const url = `http://127.0.0.1:${server.address().port}/api/toro-sales`;
  const baseline = await (await fetch(`${url}?plant=1002`)).json();
  assert.deepEqual(baseline.largeUnits.map(part => [part.itemId, part.sku, part.basePrice, part.description]), [
    ['large', 'L', 10.25, 'Toro control panel'], ['other', 'O', 15, null],
  ]);
  assert.deepEqual(baseline.totals, { revenue: 91.5, quantity: 10, pricedQuantity: 9, unpricedQuantity: 1 });
  const selection = { importedAt: baseline.importedAt, salesOrdersImportedAt: baseline.salesOrdersImportedAt, excludedItemIds: ['large'] };
  async function report(filters, overrides) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, ...overrides, filters }) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const excluded = await report({ plant: '1002' });
  assert.deepEqual(excluded.largeUnits, baseline.largeUnits);
  assert.deepEqual(excluded.salesOrderIssues, baseline.salesOrderIssues);
  assert.deepEqual(excluded.totals, { revenue: 30, quantity: 4, pricedQuantity: 3, unpricedQuantity: 1 });
  assert.deepEqual(excluded.skus.map(part => part.sku), ['E', 'U']);
  assert.equal(excluded.plants[0].revenue, 30);
  const day = await report({ plant: '1002', start: '2099-01-08', end: '2099-01-08' });
  assert.deepEqual(day.totals, excluded.totals);
  assert.match(salesPeriodCsv(day.daily, false), /2099-01-08,30\.00,4,1$/);
  const shipping = await report({ plant: '9999', useShipDates: 'true' }, { excludedItemIds: ['other'] });
  assert.equal(shipping.totals.quantity, 0);
  assert.match(shipping.shippingIssues[0].reason, /No shipping rule/);
  assert.deepEqual((await report({ plant: '1002' }, { excludedItemIds: [] })).totals, baseline.totals);

  db.exec("UPDATE sales_orders_status SET importedAt = '2026-12-02T13:00:00Z'");
  const afterSalesUpload = await report({ plant: '1002' });
  assert.deepEqual(afterSalesUpload.totals, baseline.totals);
  assert.notEqual(afterSalesUpload.salesOrdersImportedAt, baseline.salesOrdersImportedAt);
  db.exec("UPDATE toro_import_status SET importedAt = '2026-12-02T12:00:00Z'");
  const afterForecastUpload = await report({ plant: '1002' }, { salesOrdersImportedAt: afterSalesUpload.salesOrdersImportedAt });
  assert.deepEqual(afterForecastUpload.totals, baseline.totals);
  assert.notEqual(afterForecastUpload.importedAt, baseline.importedAt);
});

test('open Toro orders join daily forecast and reconcile with drilldown and export', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createApp(db, { serveStatic: false });
  db.exec(`INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES('1','Part A','A','2');
    INSERT INTO toro_demand VALUES('A','1002','2027-01-01',10)`);
  const insert = db.prepare(`INSERT INTO sales_orders
    (name, document_number, item, upc_code, quantity, quantity_fulfilled_received, status, delivery_requested, ship_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2027-03-01')`);
  const add = ({ name = plants.windom.customer, order = 'SO-1', item = 'Part A', upc = 'A',
    quantity = '7', fulfilled = '2', status = 'Pending Fulfillment', delivery = '1/1/2027' } = {}) =>
    insert.run(name, order, item, upc, quantity, fulfilled, status, delivery);
  add({ upc: 'unmatched' });
  add({ name: plants.tomah.customer, delivery: '2026-11-10', quantity: '3', fulfilled: '0' });
  add({ name: plants.exmark.customer, delivery: '2027-02-01', upc: 'UNKNOWN', item: 'Other part', quantity: '4', fulfilled: '0' });
  for (const status of ['Closed', 'Canceled', 'Cancelled', 'Billed']) add({ status });
  add({ fulfilled: '7' });
  add({ name: 'Other Company' });
  add({ name: plants.exmark.customer, order: 'SO-BAD-DATE', delivery: '2/30/2027' });
  add({ order: 'SO-BAD-QTY', fulfilled: 'invalid' });
  db.exec("INSERT INTO sales_orders_status SELECT 1,'2026-12-01T12:00:00Z',count(*) FROM sales_orders");

  const now = new Date('2026-12-01T18:00:00Z');
  const delivery = readToroSales(db, {}, now);
  assert.deepEqual(delivery.bounds, { start: '2026-12-01', end: '2027-02-01' });
  assert.deepEqual(delivery.availablePlants, ['1002', '1006', '1027']);
  assert.equal(delivery.salesOrdersImportedAt, '2026-12-01T12:00:00Z');
  assert.deepEqual(delivery.totals, { quantity: 22, revenue: 36, pricedQuantity: 18, unpricedQuantity: 4 });
  assert.equal(delivery.skus.length, 2);
  assert.equal(delivery.skus.find(row => row.sku === 'A').quantity, 18);
  assert.deepEqual(delivery.salesOrderIssues.map(issue => issue.order), ['SO-BAD-DATE', 'SO-BAD-QTY']);
  assert.deepEqual(readToroSales(db, { plant: '1002', search: 'Part A' }, now).salesOrderIssues.map(issue => issue.order), ['SO-BAD-QTY']);
  const exmark = readToroSales(db, { plant: '1027', start: '2027-02-01', end: '2027-02-01' }, now);
  assert.equal(exmark.totals.unpricedQuantity, 4);
  assert.equal(exmark.plants[0].orderQuantity, 4);
  assert.equal(exmark.plants[0].orderRevenue, 0);

  const week = bucketSales(delivery.daily, 'weekly').find(row => row.date === '2026-12-28');
  assert.equal(week.orderQuantity, 5);
  assert.equal(week.orderRevenue, 10);
  assert.equal(week.revenue - week.orderRevenue, 20);
  const january = bucketSales(delivery.daily, 'monthly').find(row => row.date === '2027-01');
  assert.equal(january.orderRevenue, week.orderRevenue);
  assert.equal(delivery.plants.find(row => row.plant === '1002').orderRevenue, week.orderRevenue);
  const detail = readToroSales(db, forecastWeekRange(week.date, delivery.range), now);
  assert.equal(detail.skus[0].quantity, week.quantity);
  assert.equal(detail.totals.revenue, week.revenue);
  assert.match(salesPeriodCsv([week], false), /2026-12-28,30\.00,15,0$/);

  const ship = readToroSales(db, { useShipDates: 'true', plant: '1002', start: '2026-12-29', end: '2026-12-29' }, now);
  assert.deepEqual(ship.daily.map(row => [row.date, row.quantity]), [['2026-12-29', 15]]);
  assert.equal(ship.daily[0].orderRevenue, 10);
  assert.match(salesPeriodCsv(bucketSales(ship.daily, 'yearly'), true), /2026,30\.00,15,0$/);
  assert.equal(readToroSales(db, { useShipDates: 'true', plant: '1002', start: '2027-01-01' }, now).totals.quantity, 0);
  add({ delivery: '2026-12-05', order: 'SO-WEEKEND' });
  const unshippable = readToroSales(db, { useShipDates: 'true', plant: '1002' }, now);
  assert.equal(unshippable.unscheduledQuantity, 0);
  assert.equal(unshippable.shippingIssues.find(issue => issue.deliveryDate === '2026-12-05').shipDate, '2026-12-01');
  assert.equal(unshippable.daily.find(row => row.date === '2026-12-01').quantity, 5);

  add({ delivery: ' ', order: 'SO-SHIP-DATE' });
  for (const useShipDates of ['false', 'true']) {
    const fallback = readToroSales(db, { useShipDates, plant: '1002', start: '2027-03-01', end: '2027-03-01' }, now);
    assert.deepEqual(fallback.daily.map(row => [row.date, row.quantity]), [['2027-03-01', 5]]);
    assert.deepEqual(fallback.salesOrderIssues.map(issue => issue.order), ['SO-BAD-QTY']);
  }
});

test('overdue orders and forecast roll into Chicago today on both date bases', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createApp(db, { serveStatic: false });
  db.exec(`INSERT INTO items(item_id,item_name,upc_code,base_price) VALUES('1','Part A','A','2');
    INSERT INTO toro_demand VALUES('A','1002','2026-11-21',10);
    INSERT INTO sales_orders_status VALUES(1,'2026-12-01T12:00:00Z',1)`);
  db.prepare(`INSERT INTO sales_orders (name, upc_code, quantity, quantity_fulfilled_received, status, delivery_requested)
    VALUES (?, 'A', '7', '2', 'Pending Fulfillment', '11/20/2026')`).run(plants.windom.customer);
  const now = new Date('2026-12-02T02:00:00Z');
  const today = '2026-12-01';
  for (const useShipDates of ['false', 'true']) {
    const overview = readToroSales(db, { useShipDates }, now);
    assert.deepEqual(overview.range, { start: today, end: today });
    assert.equal(overview.unscheduledQuantity, 0);
    const detail = readToroSales(db, { useShipDates, start: today, end: today }, now);
    assert.deepEqual(detail.daily, overview.daily);
    assert.equal(detail.skus[0].quantity, 15);
    assert.match(salesPeriodCsv(bucketSales(detail.daily, 'daily'), detail.useShipDates), /2026-12-01,30\.00,15,0$/);
    assert.equal(readToroSales(db, { useShipDates, end: '2026-11-30' }, now).totals.quantity, 0);
  }
  assert.equal(db.prepare('SELECT forecast_date FROM toro_demand').get().forecast_date, '2026-11-21');
  assert.equal(db.prepare('SELECT delivery_requested FROM sales_orders').get().delivery_requested, '11/20/2026');
});
