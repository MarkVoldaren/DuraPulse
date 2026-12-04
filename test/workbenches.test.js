import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { parse } from 'csv-parse/sync';
import JSZip from 'jszip';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { designate, filterRows } from '../server/sales-workbench.js';
import { createDictionaries, dictionaryEntries, replaceDictionary, materialCostRates, csv } from '../server/dictionaries.js';
import { normalizeColors, resolveMaterials } from '../server/dictionary-logic.js';
import { salesOrders } from '../server/sales-orders.js';
import { shipViaOptions } from '../shared/ship-via.js';

const customer = suffix => `Toro Company : The Toro Company - ${suffix}`;
test('designation rules match script spacing, aliases, exact customers and Windom boundaries', () => {
  const maps = { exmark: new Map([['part', ['part', '', 'SS', '  DCL7 - Service  ']]]), tomah: new Map() };
  assert.equal(designate(customer('27'), ' part ', maps), 'LSS   DCL7 - Service');
  assert.equal(designate(customer('27'), 'PART', maps), 'LUK DECL - UNKNOWN');
  assert.equal(designate('Other customer', 'part', maps), null);
  assert.equal(designate(`${customer('27')} `, 'part', maps), null);
  for (const [code, expected] of [['BN1', 'B1'], ['B002', 'B2'], ['l1', 'L01'], ['L10', 'L10'], ['KTS', 'LKT'], ['SRV', 'LSV'], ['WHS', 'LWH'], ['LUK', 'LUK'], ['', 'LUK'], ['bad', 'LUK']]) {
    maps.tomah.set('part', ['part', code]);
    assert.equal(designate(customer('06'), 'part', maps), `${expected}`);
  }
  for (const [n, bucket] of [[0, null], [1, 1], [104, 1], [105, 2], [116, 2], [117, 3], [121, 3], [122, null], [124, null], [125, 4], [130, 4], [131, 5], [133, 5], [134, 6], [999, 6]]) {
    assert.ok(designate(customer('02'), `${n}-part`, maps).includes(bucket ? `LC${bucket}` : 'LC?'));
  }
  assert.equal(designate(customer('02'), 'no-prefix', maps), 'LC?');
});

async function start(db, t) {
  const server = createApp(db).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: async path => (await fetch(base + path)).json(),
    raw: path => fetch(base + path),
    post: (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    upload(path, field, content, name) { const body = new FormData(); body.set(field, new Blob([content]), name); return fetch(base + path, { method: 'POST', body }); },
  };
}
const snapshot = rows => csv([Object.values(salesOrders.columns), ...rows.map(r => Object.keys(salesOrders.columns).map(f => r[f] ?? ''))]);
test('Toro shipment calendar groups effective dates and methods for all mapped plants and flags exceptions', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const app = await start(db, t);
  const base = '/api/sales-orders';
  const mappings = [
    [customer('02'), 'Windom', 'ABF Freight - 3rd Party Billing'],
    ['Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd 1030', 'Juarez Plant 2', 'Truck'],
    [customer('06'), 'Tomah', 'xpo'],
    [customer('27'), 'Exmark', 'SAIA - 3rd Party Billing'],
    [customer('34 (Intimidator)'), 'Intimidator', 'UPS Ground'],
    ['Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029', 'Juarez Plant 1', 'Courier'],
    [customer('05'), 'Plymouth', 'UPS® Standard'],
    [customer('25'), 'El Paso', 'UPS Next Day Air®'],
    [customer('31'), 'Boss', 'Courier'],
    [customer('26'), 'Sanford', 'Truck'],
    [customer('08'), 'Riverside', 'Courier'],
    ['Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1035', 'Juarez Plant 3', 'Other'],
    ['Toro Company : The Charles Machine Works, Inc.', 'Charles Machine Works', 'Courier'],
    ['Toro Company : The Toro Company', 'Corporate', 'UPS Ground'],
  ];
  const rows = [
    ...mappings.map(([name, , ship_via]) => ({ name, ship_via, ship_date: '12/4/2026' })),
    { name: '1002', ship_via: 'Truck', ship_date: '2026-12-04' },
    { name: customer('02'), ship_via: 'UPS Ground', ship_date: '12/4/2026' },
    { name: customer('02'), ship_via: '', ship_date: '12/4/2026' },
    { name: customer('02'), ship_via: 'Other', ship_date: '12/4/2026' },
    { name: customer('47'), ship_via: 'Courier', ship_date: '12/6/2026' },
    { name: customer('02'), ship_via: 'Courier', ship_date: '12/32/2026' },
    { name: 'Another Company - 02', ship_via: 'Truck', ship_date: '12/4/2026' },
  ].map((row, index) => ({ ...row, internal_id: String(index + 1), line_id: '1', status: index % 2 ? 'Pending Fulfillment' : 'Pending Approval' }));
  assert.equal((await app.upload(`${base}/import`, 'salesOrders', snapshot(rows), 'sales.csv')).status, 200);
  const queue = () => app.get(`${base}/queue`);
  const before = await queue();
  const calendar = before.toroShipmentCalendar;
  assert.deepEqual(calendar.days.map(day => day.date), ['2026-12-04', '2026-12-06']);
  assert.deepEqual(calendar.days[0].groups.map(group => group.plant).sort(), [...mappings.map(([, plant]) => plant), 'Windom'].sort());
  assert.deepEqual(calendar.days[0].groups.filter(group => group.plant === 'Windom'), [
    { plant: 'Windom', method: 'Truck', lineCount: 3 }, { plant: 'Windom', method: 'UPS', lineCount: 1 },
  ]);
  assert.deepEqual(calendar.days[0].groups.find(group => group.plant === 'Juarez Plant 3'),
    { plant: 'Juarez Plant 3', method: 'Truck', lineCount: 1 });
  assert.deepEqual(calendar.review, [
    { date: '2026-12-04', label: 'Windom', issue: 'Ship Via needs review', lineCount: 1 },
    { date: '2026-12-06', label: customer('47'), issue: 'Plant needs mapping', lineCount: 1 },
  ]);
  assert.equal(calendar.undatedLineCount, 1);
  for (const [field, value] of [['ship_date', '12/9/2026'], ['ship_via', 'Courier']]) {
    assert.equal((await app.post(`${base}/draft`, { revision: before.revision, rowId: before.rows[0].row_id, field, value })).status, 200);
  }
  const after = (await queue()).toroShipmentCalendar;
  assert.equal(after.days[0].groups.find(group => group.plant === 'Windom' && group.method === 'Truck').lineCount, 2);
  assert.deepEqual(after.days[2], { date: '2026-12-09', groups: [{ plant: 'Windom', method: 'Courier', lineCount: 1 }] });
});
test('Move Shipment stages the entire effective customer day and rejects stale selections', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const app = await start(db, t);
  const base = '/api/sales-orders';
  const makeRow = (internal_id, name, ship_date, status = 'Pending Fulfillment') =>
    ({ internal_id, name, ship_date, status, line_id: '1', ship_via: 'UPS' });
  const rows = [
    makeRow('1', 'A', '12/4/2026', 'Pending Approval'),
    makeRow('2', 'A', '2026-12-04'),
    makeRow('3', 'A', '12/3/2026'),
    makeRow('4', 'A', '12/7/2026'),
    makeRow('5', 'AB', '12/4/2026'),
    makeRow('6', 'No dates', ''),
    ...Array.from({ length: 52 }, (_, i) => makeRow(String(i + 10), 'A', '12/4/2026')),
  ];
  assert.equal((await app.upload(`${base}/import`, 'salesOrders', snapshot(rows), 'sales.csv')).status, 200);
  const queue = () => app.get(`${base}/queue`);
  const getDay = (data, date) => data.shipments.A.find(day => day.date === date);
  const sourceDate = '2026-12-04', destinationDate = '2026-12-07';
  const initial = await queue();
  assert.deepEqual(initial.customers, ['A', 'AB', 'No dates']);
  assert.deepEqual(initial.shipments['No dates'], []);
  assert.equal(getDay(initial, sourceDate).lineCount, 54);
  const edit = (row, field, value) => app.post(`${base}/draft`, { revision: initial.revision, rowId: row.row_id, field, value });
  assert.equal((await edit(initial.rows[2], 'ship_date', sourceDate)).status, 200);
  assert.equal((await edit(initial.rows[0], 'toro_prod_line', 'Keep')).status, 200);
  for (const id of ['1', '5']) db.prepare("INSERT INTO windom_orders VALUES (?, 'validated', '[]')").run(id);
  const payload = { revision: initial.revision, customer: 'A', sourceDate, destinationDate, token: getDay(initial, sourceDate).token };
  const move = overrides => app.post(`${base}/move-shipment`, { ...payload, ...overrides });
  const before = await queue();
  for (const [overrides, status] of [
    [{}, 409],
    [{ token: getDay(before, sourceDate).token, revision: 'stale' }, 409],
    [{ destinationDate: '2026-02-30' }, 400],
    [{ destinationDate: '12/04/2026' }, 400],
  ]) assert.equal((await move(overrides)).status, status);
  assert.deepEqual(await queue(), before);
  const moved = await move({ token: getDay(before, sourceDate).token });
  assert.equal(moved.status, 200);
  assert.deepEqual(await moved.json(), { moved: 55 });
  const after = await queue();
  assert.equal(getDay(after, sourceDate), undefined);
  assert.equal(getDay(after, destinationDate).lineCount, 56);
  assert.deepEqual(after.shipments.AB, before.shipments.AB);
  assert.equal(after.rows[0].proposed.toro_prod_line, 'Keep');
  assert.equal(after.rows[1].provenance.ship_date, 'manual');
  assert.equal(after.rows[0].review.status, 'review');
  assert.equal(after.rows[4].review.status, 'validated');
  const exported = parse(await (await app.raw(`${base}/export/lines`)).text());
  assert.equal(exported.length, 55);
  assert.ok(exported.slice(1).every(row => row[4] === '12/7/2026'));
  assert.equal((await move({
    sourceDate: destinationDate, destinationDate: sourceDate, token: getDay(after, destinationDate).token,
  })).status, 200);
  const restored = await queue();
  assert.deepEqual(restored.rows[0].proposed, { toro_prod_line: 'Keep' });
  assert.deepEqual(restored.rows[1].proposed, {});
  assert.equal(restored.rows[2].proposed.ship_date, '12/4/2026');
});
test('drafts persist, line exports include different designations, imports reset atomically and stale writes fail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'durapulse-workbench-'));
  const path = join(dir, 'test.sqlite');
  const db = openDatabase(path);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const app = await start(db, t);
  const rows = [
    { internal_id: '001', line_id: '1', name: customer('27'), upc_code: 'missing', ship_via: 'UPS', status: 'Pending Approval' },
    { internal_id: '001', line_id: '2', name: customer('27'), upc_code: 'missing', ship_via: 'UPS', status: 'Pending Approval' },
    { internal_id: '002', line_id: '1', name: customer('02'), upc_code: '104-part', ship_via: 'UPS', memo_main: 'Previous note\nUpdated Via DuraPulse Import' },
    { internal_id: '002', line_id: '2', name: customer('02'), upc_code: '105-part', ship_via: 'UPS' },
    { internal_id: '003', line_id: '1', name: 'Other', item: 'Item, "A"\nLabel', ship_via: 'FedEx', memo_main: 'Memo, "A"\nDock' },
    ...Array.from({ length: 65 }, (_, i) => ({ internal_id: String(i + 10), line_id: '1', name: customer('06'), upc_code: 'missing', ship_via: 'XPO' })),
  ];
  const upload = content => app.upload('/api/sales-orders/import', 'salesOrders', content, 'sales.csv');
  assert.equal((await upload(snapshot(rows))).status, 200);
  let queue = await app.get('/api/sales-orders/queue'); const oldRevision = queue.revision;
  const edit = (id, field, value, rev = oldRevision) => app.post('/api/sales-orders/draft', { revision: rev, rowId: id, field, value });
  assert.equal((await edit(queue.rows[0].row_id, 'toro_prod_line', 'Manual')).status, 200);
  assert.equal((await app.post('/api/sales-orders/auto-designate', { revision: oldRevision, customer: customer('27'), state: 'all' })).status, 200);
  queue = await app.get('/api/sales-orders/queue');
  assert.equal(queue.rows[0].toro_prod_line, 'Manual');
  assert.equal(queue.rows[1].toro_prod_line, 'LUK DECL - UNKNOWN');
  assert.equal(queue.exportCount, 2); // different line-level designations are valid
  await edit(queue.rows[0].row_id, 'toro_prod_line', null);
  await app.post('/api/sales-orders/auto-designate', { revision: oldRevision, customer: customer('27'), state: 'all' });
  const result = await app.post('/api/sales-orders/auto-designate', { revision: oldRevision, customer: customer('06'), state: 'all' });
  assert.equal((await result.json()).updated, 65); // all pages, not just 50 rows
  await app.post('/api/sales-orders/auto-designate', { revision: oldRevision, customer: customer('02'), state: 'all' });
  queue = await app.get('/api/sales-orders/queue');
  assert.equal(queue.exportCount, 69);
  assert.equal(queue.rows[4].toro_prod_line, null);
  assert.equal(filterRows(queue.rows, customer('02'), 'conflict').length, 0);
  assert.equal(filterRows(queue.rows, 'Other', 'changed').length, 0);
  assert.deepEqual(queue.shipVia, shipViaOptions);
  assert.equal(shipViaOptions.length, 34);
  assert.equal((await edit(queue.rows[4].row_id, 'ship_via', 'Custom carrier')).status, 400);
  assert.equal((await edit(queue.rows[4].row_id, 'ship_via', '')).status, 400);
  for (const option of shipViaOptions) assert.equal((await edit(queue.rows[4].row_id, 'ship_via', option)).status, 200);
  const carrierOnlyLines = parse(await (await app.raw('/api/sales-orders/export/lines')).text());
  assert.equal(carrierOnlyLines.some(r => r[0] === '003'), false);
  const carrierOnlyHeaders = parse(await (await app.raw('/api/sales-orders/export/headers')).text());
  assert.deepEqual(carrierOnlyHeaders.find(r => r[0] === '003'), ['003', 'Other', shipViaOptions.at(-1), 'Memo, "A"\nDock\nUpdated Via DuraPulse Import']);
  const strangeDesignation = 'Designation, "A"\nDock';
  await edit(queue.rows[4].row_id, 'toro_prod_line', strangeDesignation);
  await edit(queue.rows[4].row_id, 'ship_via', 'UPS Next Day Air®');
  const zipped = await app.raw('/api/sales-orders/export');
  assert.match(zipped.headers.get('content-type'), /application\/zip/);
  assert.match(zipped.headers.get('content-disposition'), /sales-order-updates-.*\.zip/);
  const zip = await JSZip.loadAsync(await zipped.arrayBuffer(), { checkCRC32: true });
  assert.deepEqual(Object.keys(zip.files).sort(), ['sales-order-approvals.csv', 'sales-order-headers.csv', 'sales-order-lines.csv']);
  const approvals = await zip.file('sales-order-approvals.csv').async('string');
  assert.deepEqual(parse(approvals), [['Internal ID', 'Status'], ['001', 'Pending Fulfillment']]);
  assert.equal(await (await app.raw('/api/sales-orders/export/approvals')).text(), approvals);
  const downloaded = parse(await zip.file('sales-order-lines.csv').async('string'));
  const headers = parse(await zip.file('sales-order-headers.csv').async('string'));
  assert.deepEqual(downloaded[0], ['Internal ID', 'Line ID', 'Item', 'Toro Prod Line #', 'Ship Date']);
  assert.deepEqual(headers[0], ['Internal ID', 'Customer', 'Ship Via', 'Memo']);
  assert.deepEqual(downloaded.find(r => r[0] === '003'), ['003', '1', 'Item, "A"\nLabel', strangeDesignation, '']);
  assert.deepEqual(headers.find(r => r[0] === '003'), ['003', 'Other', 'UPS Next Day Air®', 'Memo, "A"\nDock\nUpdated Via DuraPulse Import']);
  assert.deepEqual(headers.find(r => r[0] === '001'), ['001', customer('27'), 'UPS', 'Updated Via DuraPulse Import']); // blank memo
  assert.equal(headers.find(r => r[0] === '002')[3], 'Previous note\nUpdated Via DuraPulse Import'); // no duplicate marker
  assert.equal(db.prepare("SELECT memo_main FROM sales_orders WHERE internal_id='003'").get().memo_main, 'Memo, "A"\nDock'); // export preserves snapshot
  assert.equal(new Set(headers.slice(1).map(r => r[0])).size, headers.length - 1);
  assert.equal(await (await app.raw('/api/sales-orders/export/headers')).text(), await zip.file('sales-order-headers.csv').async('string'));
  assert.equal(await (await app.raw('/api/sales-orders/export/lines')).text(), await zip.file('sales-order-lines.csv').async('string'));
  assert.equal((await edit(queue.rows[4].row_id, 'ship_via', null)).status, 200);
  assert.equal((await app.get('/api/sales-orders/queue')).rows[4].ship_via, 'FedEx');
  assert.equal(downloaded.filter(r => r[0] === '001').length, 2);
  assert.equal(downloaded.filter(r => r[0] === '002').length, 2);
  const draftsBefore = db.prepare('SELECT count(*) AS n FROM sales_drafts').get().n;
  assert.ok(draftsBefore > 0);
  const reopened = openDatabase(path);
  try { createApp(reopened); assert.equal(reopened.prepare('SELECT count(*) AS n FROM sales_drafts').get().n, draftsBefore); } finally { reopened.close(); }
  assert.equal((await upload('wrong\nvalue')).status, 400);
  assert.equal((await app.get('/api/sales-orders/queue')).revision, oldRevision);
  db.exec(`CREATE TRIGGER fail_sales BEFORE INSERT ON sales_orders BEGIN SELECT RAISE(ABORT, 'Forced snapshot failure'); END`);
  assert.equal((await upload(snapshot(rows))).status, 500);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sales_drafts').get().n, draftsBefore);
  assert.equal((await app.get('/api/sales-orders/queue')).revision, oldRevision);
  db.exec('DROP TRIGGER fail_sales');
  assert.equal((await edit(queue.rows[0].row_id, 'name', 'bad')).status, 400);
  assert.equal((await app.post('/api/sales-orders/auto-designate', { revision: oldRevision }, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await upload(snapshot(rows))).status, 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sales_drafts').get().n, 0);
  const emptyZip = await JSZip.loadAsync(await (await app.raw('/api/sales-orders/export')).arrayBuffer());
  assert.deepEqual(parse(await emptyZip.file('sales-order-headers.csv').async('string')), [['Internal ID', 'Customer', 'Ship Via', 'Memo']]);
  assert.deepEqual(parse(await emptyZip.file('sales-order-lines.csv').async('string')), [['Internal ID', 'Line ID', 'Item', 'Toro Prod Line #', 'Ship Date']]);
  assert.equal((await edit(queue.rows[0].row_id, 'ship_via', 'stale')).status, 409);
  assert.equal((await app.post('/api/sales-orders/auto-designate', { revision: oldRevision })).status, 409);
});

// Minimal real ZIP/XLSX fixture, with a shared string and an intentionally invalid auxiliary sheet.
function workbook() {
  const files = {
    'xl/workbook.xml': '<workbook xmlns:r="relationships"><sheets><sheet name="Sheet1" r:id="r1"/><sheet name="Ignore" r:id="r2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/first.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>part-é</t></si></sst>',
    'xl/worksheets/first.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Material</t></is></c><c r="E1" t="inlineStr"><is><t>Stock placement</t></is></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="E2" t="inlineStr"><is><t>BN2</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/ignored.xml': 'not XML',
  };
  const local = [], central = []; let offset = 0;
  for (const [path, xml] of Object.entries(files)) {
    const name = Buffer.from(path), data = Buffer.from(xml), header = Buffer.alloc(30), entry = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, data); entry.writeUInt32LE(0x02014b50); header.copy(entry, 6, 4, 30); entry.writeUInt32LE(offset, 42);
    central.push(entry, name); offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central), footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50); footer.writeUInt16LE(central.length / 2, 8); footer.writeUInt16LE(central.length / 2, 10);
  footer.writeUInt32LE(directory.length, 12); footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, footer]);
}
test('dictionary APIs seed, return complete data, replace CSV/XLSX atomically, and retain edits on restart', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const app = await start(db, t);
  const seeded = dictionaryEntries(db, 'exmark');
  assert.ok(seeded.length > 150);
  assert.equal((await app.get('/api/dictionaries/exmark')).entries.length, seeded.length);
  const contents = csv([['Part Number', 'Description', 'Code', 'Label'], ['  part  ', 'desc', '74', '  label  '], ['', '', '', ''], ['part', 'new', 'SS', '  Service  ']]);
  const replaced = await app.upload('/api/dictionaries/exmark/import', 'dictionary', contents, 'dictionary.csv');
  assert.equal(replaced.status, 200);
  assert.deepEqual(await replaced.json(), { count: 1, skipped: 1, duplicates: 1 });
  assert.deepEqual(dictionaryEntries(db, 'exmark'), [['part', 'new', 'SS', '  Service']]);
  const before = dictionaryEntries(db, 'exmark');
  for (const content of ['wrong\nvalue', 'Part Number,Description,Code,Label\n,,,', 'Part Number,Description,Code,Label\n"bad']) {
    assert.equal((await app.upload('/api/dictionaries/exmark/import', 'dictionary', content, 'bad.csv')).status, 400);
    assert.deepEqual(dictionaryEntries(db, 'exmark'), before);
  }
  assert.equal((await app.post('/api/dictionaries/exmark/entry', { values: ['part', 'manual', '75', 'label'] })).status, 200);
  assert.equal((await app.post('/api/dictionaries/exmark/entry', { values: ['', '', '', ''] })).status, 400);
  createDictionaries(db);
  assert.equal(dictionaryEntries(db, 'exmark')[0][1], 'manual');
  assert.deepEqual(parse(await (await app.raw('/api/dictionaries/exmark/export')).text())[1], ['part', 'manual', '75', 'label']);
  const xlsx = await app.upload('/api/dictionaries/tomah/import', 'dictionary', workbook(), 'tomah.xlsx');
  assert.equal(xlsx.status, 200, JSON.stringify(await xlsx.clone().json()));
  assert.deepEqual(dictionaryEntries(db, 'tomah'), [['part-é', 'BN2']]);
  assert.equal((await app.upload('/api/dictionaries/exmark/import', 'dictionary', workbook(), 'wrong.xlsx')).status, 400);
  const bushHog = '/api/dictionaries/bush-hog';
  db.prepare('INSERT INTO items(item_id,item_name,upc_code,on_hand) VALUES(?,?,?,?)').run('bh', ' d607-1386 ', 'D607', '0');
  const seededBushHog = await app.get(bushHog);
  assert.equal(seededBushHog.entries.length, 180);
  assert.deepEqual(seededBushHog.entries.find(([part]) => part === 'D607-1386'), ['D607-1386', '120', '50', '150']);
  assert.deepEqual(seededBushHog.matchedParts, ['D607-1386']);
  assert.deepEqual(seededBushHog.inventory, [['D607-1386', '0']]);
  const updated = ['D607', '121', '51', '151'];
  assert.equal((await app.post(`${bushHog}/entry`, { originalPart: 'D607-1386', values: updated })).status, 200);
  createDictionaries(db);
  db.prepare('UPDATE items SET on_hand = ? WHERE item_id = ?').run('25', 'bh');
  const editedBushHog = await app.get(bushHog);
  assert.equal(editedBushHog.entries.length, 180);
  assert.deepEqual(editedBushHog.entries.find(([part]) => part === 'D607'), updated);
  assert.deepEqual(editedBushHog.matchedParts, ['D607']);
  assert.deepEqual(editedBushHog.inventory, [['D607', '25']]);
  const [headers, ...exported] = parse(await (await app.raw(`${bushHog}/export`)).text());
  assert.equal(headers.at(-1), 'On Hand');
  assert.deepEqual(exported.find(([part]) => part === 'D607'), [...updated, '25']);
  assert.equal(exported.find(([part]) => part !== 'D607').at(-1), '');
  db.exec(`CREATE TRIGGER fail_dictionary BEFORE INSERT ON dictionary_entries BEGIN SELECT RAISE(ABORT, 'Forced dictionary failure'); END`);
  assert.throws(() => replaceDictionary(db, 'exmark', [['new', '', 'SS', 'new']]));
  assert.equal(dictionaryEntries(db, 'exmark')[0][1], 'manual');
});

test('material/color dictionaries normalize keys and cost synchronization retains entered prices atomically', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const app = await start(db, t);
  assert.equal(dictionaryEntries(db, 'material').length, 273);
  assert.equal(dictionaryEntries(db, 'color').length, 398);
  assert.equal(materialCostRates(db).length, 146);
  assert.ok(materialCostRates(db).every(r => r.pricePerSqFt === null));
  const materialCsv = csv([['Unique Items', 'Type', 'Dictionary'],
    [' Raw A ', 'Material', 'Film'], ['RAW A', 'Material', 'FILM'],
    ['Raw B', 'Overlay', 'film'], ['Raw C', 'Laminate', 'Clear'],
    ['Ignored', 'Labor', 'Cutting'], ['incomplete', '', ''], ['', 'Material', 'blank']]);
  const uploaded = await app.upload('/api/dictionaries/material/import', 'dictionary', materialCsv, 'materials.csv');
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await uploaded.json(), { count: 4, skipped: 2, duplicates: 1 });
  assert.deepEqual(dictionaryEntries(db, 'material').find(r => r[0] === 'RAW A'), ['RAW A', 'Material', 'FILM']);
  let rates = (await app.get('/api/dictionaries/cost-rates')).rates;
  assert.equal(rates.filter(r => r.active).length, 2);
  assert.ok(rates.some(r => !r.active)); // original keys are retained
  const save = pricePerSqFt => app.post('/api/dictionaries/cost-rates/entry', { normalizedKey: ' FILM ', pricePerSqFt });
  for (const invalid of ['', '1.2', null, -1]) assert.equal((await save(invalid)).status, 400);
  assert.equal((await save(0)).status, 200);
  assert.equal((await save(1.2345)).status, 200);
  assert.equal((await app.post('/api/dictionaries/cost-rates/entry', { normalizedKey: 'not-a-key', pricePerSqFt: 1 })).status, 404);
  assert.equal((await app.post('/api/dictionaries/cost-rates/sync', {})).status, 200);
  createDictionaries(db);
  assert.equal(materialCostRates(db).find(r => r.normalizedKey === 'film').pricePerSqFt, 1.2345);
  assert.equal((await app.post('/api/dictionaries/material/entry', { values: ['raw a', 'Material', 'New Film'] })).status, 200);
  assert.equal(dictionaryEntries(db, 'material').filter(r => r[0].toLowerCase() === 'raw a').length, 1);
  assert.equal(materialCostRates(db).find(r => r.normalizedKey === 'new film').pricePerSqFt, null);
  replaceDictionary(db, 'material', [['Only', 'Material', 'New Film']]);
  assert.equal(materialCostRates(db).find(r => r.normalizedKey === 'film').active, false);
  assert.equal(materialCostRates(db).find(r => r.normalizedKey === 'film').pricePerSqFt, 1.2345);
  const previous = dictionaryEntries(db, 'material');
  db.exec(`CREATE TRIGGER reject_cost BEFORE INSERT ON material_cost_rates BEGIN SELECT RAISE(ABORT, 'Forced cost failure'); END`);
  assert.throws(() => replaceDictionary(db, 'material', [['will rollback', 'Material', 'Another key']]));
  assert.deepEqual(dictionaryEntries(db, 'material'), previous);
  assert.equal(materialCostRates(db).some(r => r.normalizedKey === 'another key'), false);
  db.exec('DROP TRIGGER reject_cost');
  const colors = csv([['raw_token', 'Mapping'], [' BLACK ', 'Old'], ['black', 'Black'], ['invalid', ''], ['white', 'UVWhite']]);
  assert.equal((await app.upload('/api/dictionaries/color/import', 'dictionary', colors, 'colors.csv')).status, 200);
  assert.deepEqual(dictionaryEntries(db, 'color'), [['black', 'Black'], ['white', 'UVWhite']]);
  assert.equal((await app.post('/api/dictionaries/color/entry', { values: [' BLACK ', 'New Black'] })).status, 200);
  assert.equal(dictionaryEntries(db, 'color').length, 2);
  assert.equal((await app.post('/api/dictionaries/color/entry', { values: ['empty', ''] })).status, 400);
  assert.deepEqual(parse(await (await app.raw('/api/dictionaries/color/export')).text())[0], ['raw_token', 'Mapping']);
  const preview = await app.post('/api/dictionaries/preview', { colors: 'black/white', components: ['Only', 'Unknown'] });
  assert.equal(preview.status, 200);
  const resolved = await preview.json();
  assert.deepEqual(resolved.colors, ['New Black', 'UVWhite']);
  assert.deepEqual(resolved.materials.missing, ['Unknown']);
  assert.equal(resolved.materials.totalPricePerSqFt, null);
});

test('lookup logic matches JITFormat color rules, first material assignment, and unique-key costing', () => {
  assert.deepEqual(normalizeColors(' black /white(black), NO PRINTING, 0, custom_white, raw_token, skipme', [
    ['black', 'Black'], ['white', 'UVWhite'], ['skipme', 'skip'],
  ]), ['Black', 'UVWhite', 'White', 'Raw Token', 'skipme']);
  const entries = [['raw', 'Material', 'Film'], ['overlay', 'Overlay', 'FILM'], ['other', 'Material', 'Unused'], ['clear', 'Laminate', 'Clear'], ['labor', 'Labor', 'Cut']];
  const rates = [{ normalizedKey: 'film', pricePerSqFt: 2 }, { normalizedKey: 'clear', pricePerSqFt: 0 }];
  const result = resolveMaterials([' RAW ', 'overlay', 'other', 'clear', 'labor'], entries, rates);
  assert.equal(result.assignments.Material, 'Film');
  assert.equal(result.assignments.Overlay, 'FILM');
  assert.equal(result.totalPricePerSqFt, 2);
  assert.deepEqual(result.ignored, ['labor']);
  assert.equal(resolveMaterials(['clear'], entries, []).totalPricePerSqFt, null);
  assert.equal(resolveMaterials([], entries, []).totalPricePerSqFt, null);
});
