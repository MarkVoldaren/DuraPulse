import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { maxSnapshotBytes } from '../server/toro-snapshot.js';

function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [path, xml] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(xml);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(central.length / 2, 8);
  footer.writeUInt16LE(central.length / 2, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, footer]);
}

function column(index) {
  return index ? column(Math.floor((index - 1) / 26)) + String.fromCharCode(65 + (index - 1) % 26) : '';
}

const formatDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});
const text = (ref, value) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const number = (ref, value) => `<c r="${ref}"><v>${value}</v></c>`;

function workbook(rows, days = 365) {
  const dates = Array.from({ length: days }, (_, i) =>
    text(`${column(i + 4)}4`, formatDate.format(new Date(Date.UTC(2026, 10, 9 + i))).replace('Sept', 'Sep')));
  const header = `<row r="4">${text('A4', 'Customer part no.')}${text('B4', 'Plant ID')}${text('C4', 'Key figures')}${dates.join('')}</row>`;
  const body = rows.map(([part, plant, quantity, figure = 'Order forecast', dateColumn = 'D'], i) => {
    const row = i + 5;
    return `<row r="${row}">${text(`A${row}`, part)}${text(`B${row}`, plant)}${text(`C${row}`, figure)}${number(`${dateColumn}${row}`, quantity)}</row>`;
  });
  return zip({
    'xl/workbook.xml': '<workbook xmlns:r="relationships"><sheets><sheet name="Product" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId2" Type="internal/worksheet" Target="worksheets/product.xml"/></Relationships>',
    'xl/worksheets/product.xml': `<worksheet><sheetData>${header}${body.join('')}</sheetData></worksheet>`,
    'xl/worksheets/ignored.xml': 'This sheet must not be read.',
  });
}

test('authenticated Toro snapshots round-trip between instances and preserve the previous forecast on failure', async t => {
  const key = 'RUNNING_ABC_SNAPSHOT_PASSWORD';
  const originalPassword = process.env[key];
  delete process.env[key];
  t.after(() => {
    if (originalPassword === undefined) delete process.env[key];
    else process.env[key] = originalPassword;
  });
  async function instance() {
    const db = openDatabase(':memory:');
    const server = createApp(db).listen(0, '127.0.0.1');
    t.after(() => { server.close(); db.close(); });
    await once(server, 'listening');
    return { db, base: `http://127.0.0.1:${server.address().port}/api/toro-forecast` };
  }
  const source = await instance();
  const target = await instance();
  const upload = (base, route, field, contents, file, headers) => {
    const body = new FormData();
    body.set(field, new Blob([contents]), file);
    return fetch(`${base}/${route}`, { method: 'POST', body, headers });
  };
  const download = (base, headers) => fetch(`${base}/snapshot`, { headers });
  const importSnapshot = contents => upload(target.base, 'snapshot', 'snapshot', contents, 'forecast.ndjson', auth);
  const rows = db => db.prepare('SELECT * FROM toro_demand ORDER BY customer_part_number, plant_id, forecast_date').all();
  const status = async base => (await fetch(base)).json();
  assert.equal((await download(source.base)).status, 503);
  process.env[key] = 'snapshot test π';
  const auth = { Authorization: `Bearer ${encodeURIComponent(process.env[key])}` };
  const proxyHeaders = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'forecast.example' };
  const workbookFile = workbook([['0001', '002', 1.5], ['0002', '003', 2]]);
  assert.equal((await download(source.base)).status, 401);
  assert.equal((await download(source.base, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await upload(target.base, 'snapshot', 'snapshot', '', 'forecast.ndjson')).status, 401);
  assert.equal((await download(source.base, auth)).status, 404);
  assert.equal((await upload(source.base, 'import', 'forecast', workbookFile, 'forecast.xlsx', proxyHeaders)).status, 401);
  assert.equal((await upload(source.base, 'import', 'forecast', workbookFile, 'forecast.xlsx', { ...proxyHeaders, ...auth })).status, 200);
  const exported = await download(source.base, auth);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /toro-forecast-snapshot\.ndjson/);
  const snapshot = await exported.text();
  target.db.exec("INSERT INTO items (item_id) VALUES ('keep')");
  const imported = await importSnapshot(snapshot);
  assert.equal(imported.status, 200);
  const previous = await imported.json();
  assert.equal(previous.demandRowCount, 2);
  assert.equal(previous.partPlantCount, 2);
  assert.deepEqual(rows(target.db), rows(source.db));
  const [header, first, second] = snapshot.trimEnd().split('\n');
  for (const invalid of [
    '',
    snapshot.slice(0, -1),
    `${header}\n${first}\n`,
    `${header}\n${first}\n${first}\n`,
    `${header}\n${second}\n["part","plant","2026-02-30",1]\n`,
    snapshot.replace('"version":1', '"version":2'),
  ]) {
    assert.equal((await importSnapshot(invalid)).status, 400);
    assert.deepEqual(await status(target.base), previous);
    assert.deepEqual(rows(target.db), rows(source.db));
  }

  const boundary = 'forecast-test-boundary';
  const multipart = { ...auth, 'Content-Type': `multipart/form-data; boundary=${boundary}` };
  const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="snapshot"; filename="forecast.ndjson"\r\n\r\n`;
  const pending = request(`${target.base}/snapshot`, { method: 'POST', headers: multipart });
  pending.on('error', () => {});
  pending.write(prefix);
  async function workbookProbe() {
    return (await fetch(`${target.base}/import`, { method: 'POST' })).status;
  }
  try {
    let code;
    for (let attempt = 0; attempt < 40; attempt++) {
      code = await workbookProbe();
      if (code === 409) break;
      await delay(25);
    }
    assert.equal(code, 409);
  } finally {
    pending.destroy();
  }
  let code;
  for (let attempt = 0; attempt < 40; attempt++) {
    code = await workbookProbe();
    if (code === 400) break;
    await delay(25);
  }
  assert.equal(code, 400);

  const chunk = Buffer.alloc(1024 * 1024, 32);
  async function* oversized() {
    yield Buffer.from(prefix);
    for (let bytes = 0; bytes <= maxSnapshotBytes; bytes += chunk.length) yield chunk;
    yield Buffer.from(`\r\n--${boundary}--\r\n`);
  }
  const rejected = await fetch(`${target.base}/snapshot`, {
    method: 'POST', headers: multipart, body: oversized(), duplex: 'half',
  });
  assert.equal(rejected.status, 413);
  assert.deepEqual(await status(target.base), previous);
  assert.deepEqual(rows(target.db), rows(source.db));
  const emptyWorkbook = workbook([['0001', '002', 0]]);
  assert.equal((await upload(source.base, 'import', 'forecast', emptyWorkbook, 'forecast.xlsx')).status, 200);
  const empty = await (await download(source.base, auth)).text();
  const cleared = await importSnapshot(empty);
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).demandRowCount, 0);
  assert.deepEqual(rows(target.db), []);
  assert.equal(target.db.prepare('SELECT item_id FROM items').get().item_id, 'keep');
});

test('Toro intake replaces only dated positive demand and rolls back rejected imports', async t => {
  const db = openDatabase(':memory:');
  const server = createApp(db).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    db.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/toro-forecast`;
  const status = async () => (await fetch(base)).json();
  const upload = async file => {
    const body = new FormData();
    body.set('forecast', new Blob([file]), 'forecast.xlsx');
    const response = await fetch(`${base}/import`, { method: 'POST', body });
    return [response.status, await response.json()];
  };
  assert.equal((await status()).importedAt, null);
  const download = await fetch(new URL('/api/exports/toro-forecast-16-week', base));
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type'), /^text\/csv\b/);
  assert.match(download.headers.get('content-disposition'), /^attachment; filename=("?)16-week-Toro-Forecast-\d{4}-\d{2}-\d{2}\.csv\1$/);
  assert.match(await download.text(), /^PartNumber,PlantOrCode,(?:\d+\/\d+\/\d{4},){15}\d+\/\d+\/\d{4}\r\n$/);
  db.exec("INSERT INTO items (item_id) VALUES ('parts-snapshot')");

  const [created, original] = await upload(workbook([
    ['0001', '002', 1.5, 'Order forecast', 'E'],
    ['0001', '003', 2],
    ['0002', '002', 0],
    ['0003', '002', 999, 'Cumulative forecast'],
  ]));
  assert.equal(created, 200, JSON.stringify(original));
  assert.equal(original.partPlantCount, 2);
  assert.equal(original.demandRowCount, 2);
  assert.deepEqual(db.prepare('SELECT * FROM toro_demand ORDER BY plant_id').all().map(row => ({ ...row })), [
    { customer_part_number: '0001', plant_id: '002', forecast_date: '2026-11-10', quantity: 1.5 },
    { customer_part_number: '0001', plant_id: '003', forecast_date: '2026-11-09', quantity: 2 },
  ]);
  for (const [file, message] of [
    [Buffer.from('invalid ZIP'), /valid Toro/],
    [workbook([['0001', '002', 1]], 364), /365 consecutive/],
    [workbook([['0001', '002', -1]]), /Product!D5/],
    [workbook([['0001', '002', 'NaN']]), /Product!D5/],
    [workbook([['0001', '', 1]]), /Product row 5/],
    [workbook([['0001', '002', 1], ['0001', '002', 2]]), /Duplicate.*Product!D6/],
    [workbook([['0001', '002', 0, 'Forecast commit']]), /No Order forecast/],
  ]) {
    const [code, error] = await upload(file);
    assert.equal(code, 400);
    assert.match(error.error, message);
    assert.deepEqual(await status(), original);
  }

  db.exec(`CREATE TRIGGER reject_forecast BEFORE INSERT ON toro_demand
    BEGIN SELECT RAISE(ABORT, 'Forced Toro write failure'); END`);
  assert.equal((await upload(workbook([['0004', '004', 10]])))[0], 500);
  assert.deepEqual(await status(), original);
  assert.equal(db.prepare('SELECT count(*) AS count FROM toro_demand').get().count, 2);
  db.exec('DROP TRIGGER reject_forecast');

  const [replaced, next] = await upload(workbook([['0004', '004', 10]]));
  assert.equal(replaced, 200);
  assert.equal(next.demandRowCount, 1);
  assert.equal(db.prepare('SELECT customer_part_number FROM toro_demand').get().customer_part_number, '0004');
  const [cleared, empty] = await upload(workbook([['0004', '004', 0]]));
  assert.equal(cleared, 200);
  assert.equal(empty.partPlantCount, 0);
  assert.equal(empty.demandRowCount, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM toro_demand').get().count, 0);
  assert.equal(db.prepare('SELECT item_id FROM items').get().item_id, 'parts-snapshot');
});
