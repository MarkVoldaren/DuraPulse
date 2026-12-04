import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { datasets, readCsv } from '../server/import.js';

function fixture(field, rows) {
  const columns = Object.entries(datasets[field].columns)
    .filter(([key]) => !datasets[field].optional?.includes(key))
    .reverse();
  const escape = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [
    columns.map(([, header]) => escape(header)).join(','),
    ...rows.map(row => columns.map(([key]) => escape(row[key])).join(',')),
  ].join('\r\n');
}

function sample(itemId) {
  return {
    itemMaster: fixture('itemMaster', [{ item_id: itemId, item_name: 'Part, "A"\nsecond line', upc_code: '00042' }]),
    bomConnectors: fixture('bomConnectors', [{ item_id: itemId, bom_id: '7' }]),
    bomComponents: fixture('bomComponents', [{ bom_id: '7', revision_id: '8', component_id: '9', quantity: '0.25' }]),
  };
}

test('reads the uppercase NetSuite CUTOUTS header and preserves explicit zero', () => {
  const csv = fixture('itemMaster', [{ item_id: '001' }, { item_id: '002' }, { item_id: '003' }])
    .split('\r\n')
    .map((line, index) => `${line},${['CUTOUTS', '1', '0', ''][index]}`)
    .join('\r\n');
  const rows = readCsv({ originalname: 'items.csv', buffer: Buffer.from(csv) }, datasets.itemMaster);
  const cutoutsIndex = Object.keys(datasets.itemMaster.columns).indexOf('cutouts');
  assert.deepEqual(rows.map(row => row[cutoutsIndex]), ['1', '0', null]);
});

test('skips only the final Overall Total record in an Item Master CSV', () => {
  const csv = fixture('itemMaster', [{ item_id: '001', item_name: 'Café\nDecal' }]);
  const read = contents => readCsv({ originalname: 'items.csv', buffer: Buffer.from(contents) }, datasets.itemMaster);
  const rows = read(csv);
  assert.equal(rows.length, 1);
  assert.deepEqual(read(`${csv}\r\n"Overall Total"\r\n\r\n`), rows);
  assert.throws(() => read(`${csv}\r\nOverall Total\r\n001`), /Malformed CSV/);
  assert.throws(() => read(`${csv}\r\nOther`), /Malformed CSV/);
});

async function start(db, t) {
  const server = createApp(db).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    db.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    status: async () => (await fetch(`${base}/api/database`)).json(),
    upload(files, options) {
      const body = new FormData();
      for (const [field, csv] of Object.entries(files)) {
        body.set(field, new Blob([csv]), `${field}.csv`);
      }
      return fetch(`${base}/api/import`, { method: 'POST', body, ...options });
    },
  };
}

test('replaces all tables and keeps the previous snapshot on rejected or failed imports', async t => {
  const db = openDatabase(':memory:');
  const app = await start(db, t);
  assert.equal((await app.status()).importedAt, null);

  const initial = sample('001');
  const first = await app.upload({
    ...initial,
    itemMaster: `\uFEFF${fixture('itemMaster', [
      { item_id: '001', item_name: 'Part, "A"\nsecond line', upc_code: '00042' },
      { item_id: '002' },
    ])}`,
  });
  assert.equal(first.status, 200);
  const old = await first.json();
  assert.deepEqual(old.counts, { itemMaster: 2, bomConnectors: 1, bomComponents: 1 });
  assert.equal(old.warnings.componentsWithoutItem, 1);
  const item = db.prepare("SELECT item_name, upc_code, cutouts FROM items WHERE item_id = '001'").get();
  assert.deepEqual({ ...item }, { item_name: 'Part, "A"\nsecond line', upc_code: '00042', cutouts: null });

  const replacement = sample('003');
  const invalid = [
    { ...replacement, bomConnectors: replacement.bomComponents },
    { ...replacement, bomComponents: `${replacement.bomComponents}\r\n"unclosed` },
    { ...replacement, itemMaster: fixture('itemMaster', [{ item_id: '003' }, { item_id: '003' }]) },
    { ...replacement, itemMaster: fixture('itemMaster', []) },
    { itemMaster: replacement.itemMaster },
  ];
  for (const files of invalid) {
    const result = await app.upload(files);
    assert.equal(result.status, 400);
    assert.deepEqual(await app.status(), old);
  }
  const blocked = await app.upload(replacement, { headers: { Origin: 'https://example.org' } });
  assert.equal(blocked.status, 403);

  db.exec(`CREATE TRIGGER reject_component BEFORE INSERT ON bom_components
    BEGIN SELECT RAISE(ABORT, 'Forced component write failure'); END`);
  const failed = await app.upload(replacement);
  assert.equal(failed.status, 500);
  assert.deepEqual(await app.status(), old);
  assert.equal(db.prepare("SELECT count(*) AS count FROM items WHERE item_id = '001'").get().count, 1);
  assert.equal(db.prepare("SELECT count(*) AS count FROM bom_connectors WHERE item_id = '001'").get().count, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM bom_components').get().count, 1);
  db.exec('DROP TRIGGER reject_component');

  const replaced = await app.upload(replacement);
  assert.equal(replaced.status, 200);
  assert.deepEqual((await replaced.json()).counts, { itemMaster: 1, bomConnectors: 1, bomComponents: 1 });
  assert.equal(db.prepare('SELECT item_id FROM items').get().item_id, '003');
  assert.equal(db.prepare('SELECT item_id FROM bom_connectors').get().item_id, '003');
});

test('imports the supplied exports and persists the result', {
  skip: !process.env.DURAPULSE_EXPORT_DIR,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'durapulse-test-'));
  const path = join(dir, 'test.sqlite');
  const db = openDatabase(path);
  const app = await start(db, t);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = {
    itemMaster: 'DURAPULSEItemMasterListResults609.csv',
    bomConnectors: 'PARTVIEWERBomConnectorResults334.csv',
    bomComponents: 'PARTVIEWERBomComponentsResults483.csv',
  };
  const files = await Promise.all(Object.entries(names).map(async ([field, name]) =>
    [field, await readFile(join(process.env.DURAPULSE_EXPORT_DIR, name))]));
  const response = await app.upload(Object.fromEntries(files));
  const summary = await response.json();
  assert.equal(response.status, 200, JSON.stringify(summary));
  assert.deepEqual(summary.counts, { itemMaster: 67937, bomConnectors: 106703, bomComponents: 127683 });
  assert.deepEqual(summary.warnings, {
    connectorsWithoutItem: 32993,
    componentsWithoutItem: 127683,
    connectorsWithoutComponents: 851,
    componentsWithoutConnector: 1514,
  });
  const reopened = openDatabase(path);
  try {
    assert.deepEqual(JSON.parse(reopened.prepare('SELECT summary FROM import_summary').get().summary), summary);
    assert.equal(reopened.prepare('SELECT count(*) AS count FROM bom_components').get().count, 127683);
  } finally {
    reopened.close();
  }
});
