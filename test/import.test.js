import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { datasets, readCsv } from '../server/import.js';
import { insertSnapshot } from '../server/abc-store.js';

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

async function start(db, t, options) {
  const server = createApp(db, options).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    db.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    status: async () => (await fetch(`${base}/api/database`)).json(),
    executiveHealth: async () => (await fetch(`${base}/api/executive-stock-health`)).json(),
    upload(files, options) {
      const body = new FormData();
      for (const [field, csv] of Object.entries(files)) {
        body.set(field, new Blob([csv]), `${field}.csv`);
      }
      return fetch(`${base}/api/import`, { method: 'POST', body, ...options });
    },
  };
}

test('first successful item upload captures ABC health once per Chicago Sunday week', async t => {
  const db = openDatabase(':memory:');
  let timestamp = '2026-12-13T05:59:59Z'; // Saturday at 11:59:59 p.m. in Chicago
  const app = await start(db, t, { abcClock: () => new Date(timestamp) });
  const uploadWeeks = weeks => weeks.filter(week => week.weekStart >= '2026-12-06');
  insertSnapshot(db, { id: 's1', label: 'December ABC', costBasis: 'stackCost', createdAt: timestamp }, [
    { partNumber: '00042', abcClass: 'A', safetyStock: 10 },
    { partNumber: '00043', abcClass: 'A', safetyStock: 10 },
  ]);
  const upload = onHand => app.upload({
    ...sample('001'),
    itemMaster: fixture('itemMaster', [
      { item_id: '001', upc_code: '00042', on_hand: onHand, outsourced: 'Printed' },
      { item_id: '002', upc_code: '00043', on_hand: '0', outsourced: 'Outsourced' },
    ]),
  });
  assert.equal((await app.upload({})).status, 400);
  assert.deepEqual(uploadWeeks((await app.executiveHealth()).weeks), [{ weekStart: '2026-12-06', capture: null }]);
  assert.equal((await upload('10')).status, 200);
  const [saturday] = uploadWeeks((await app.executiveHealth()).weeks);
  assert.equal(saturday.weekStart, '2026-12-06');
  assert.equal(saturday.capture.importedAt, '2026-12-13T05:59:59.000Z');
  assert.equal(saturday.capture.baseline.id, 's1');
  assert.deepEqual(saturday.capture.byClass.A, { atSafety: 1, below: 0, unavailable: 0 });
  const { byClass, ...source } = saturday.capture;
  db.prepare('UPDATE abc_weekly_stock_health SET data=? WHERE week_start=?')
    .run(JSON.stringify({ ...source, scopes: { standard: byClass, all: { A: { below: 999 } } } }), saturday.weekStart);

  timestamp = '2026-12-13T06:00:00Z'; // Sunday at midnight in Chicago
  assert.equal((await upload('9')).status, 200);
  const [, sunday] = uploadWeeks((await app.executiveHealth()).weeks);
  assert.equal(sunday.weekStart, '2026-12-13');
  assert.equal(sunday.capture.byClass.A.below, 1);
  timestamp = '2026-12-14T12:00:00Z';
  assert.equal((await upload('100')).status, 200);
  const result = await app.executiveHealth();
  assert.equal(result.rows[0].onHand, 100);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(uploadWeeks(result.weeks), [saturday, sunday]);

  timestamp = '2026-12-27T12:00:00Z';
  assert.equal((await upload('11')).status, 200);
  const [, , gap, next] = uploadWeeks((await app.executiveHealth()).weeks);
  assert.deepEqual(gap, { weekStart: '2026-12-20', capture: null });
  assert.equal(next.weekStart, '2026-12-27');
  assert.equal(next.capture.byClass.A.atSafety, 1);
});

test('backfills the four screenshot counts in Sunday weeks without replacing saved history', async t => {
  const db = openDatabase(':memory:');
  const options = { abcClock: () => new Date('2026-12-11T12:00:00Z') };
  const app = await start(db, t, options);
  const historical = (await app.executiveHealth()).weeks.filter(week => week.capture);
  assert.deepEqual(historical.map(({ weekStart, capture }) => [
    weekStart, capture.observedOn, ...Object.values(capture.byClass).map(group => group.below),
  ]), [
    ['2026-10-18', '2026-10-18', 30, 42, 28],
    ['2026-10-25', '2026-10-25', 36, 48, 30],
    ['2026-11-01', '2026-11-01', 35, 38, 27],
    ['2026-11-08', '2026-11-09', 40, 42, 31],
  ]);
  const scoredTotals = { A: 168, B: 318, C: 813 };
  for (const week of historical) {
    for (const [key, group] of Object.entries(week.capture.byClass)) {
      assert.equal(group.below + group.atSafety, scoredTotals[key]);
    }
  }
  const countsOnly = JSON.stringify({ observedOn: '2026-10-25', byClass: { A: { below: 36 }, B: { below: 48 }, C: { below: 30 } } });
  db.prepare("UPDATE abc_weekly_stock_health SET data=? WHERE week_start='2026-10-25'").run(countsOnly);
  const saved = JSON.stringify({ importedAt: '2026-10-18T14:00:00Z', byClass: { A: { atSafety: 40, below: 31 } } });
  db.prepare("UPDATE abc_weekly_stock_health SET data=? WHERE week_start='2026-10-18'").run(saved);
  createApp(db, options);
  assert.equal(db.prepare('SELECT count(*) AS count FROM abc_weekly_stock_health').get().count, 4);
  assert.equal(db.prepare("SELECT data FROM abc_weekly_stock_health WHERE week_start='2026-10-18'").get().data, saved);
  assert.deepEqual((await app.executiveHealth()).weeks.find(week => week.weekStart === '2026-10-25').capture.byClass,
    historical[1].capture.byClass);
});

test('seeds December 6 from the loaded inventory and captures December 13 on its first upload', async t => {
  const db = openDatabase(':memory:');
  let timestamp = '2026-12-11T12:00:00Z';
  const options = { abcClock: () => new Date(timestamp) };
  const app = await start(db, t, options);
  insertSnapshot(db, { id: 'current', label: 'Current ABC', costBasis: 'stackCost', createdAt: timestamp }, [
    { partNumber: '00042', abcClass: 'A', safetyStock: 10 },
  ]);
  const importedAt = '2026-12-10T14:30:00Z';
  db.prepare('INSERT INTO import_summary VALUES(1,?)').run(JSON.stringify({ importedAt }));
  db.exec("INSERT INTO items(item_id,upc_code,on_hand) VALUES('001','00042','5')");
  createApp(db, options); // Startup with both data sources already loaded.
  const seeded = (await app.executiveHealth()).weeks.at(-1);
  assert.equal(seeded.weekStart, '2026-12-06');
  assert.equal(seeded.capture.importedAt, importedAt);
  assert.equal(seeded.capture.fromLoadedSnapshot, true);
  assert.equal(seeded.capture.byClass.A.below, 1);

  const upload = onHand => app.upload({
    ...sample('001'),
    itemMaster: fixture('itemMaster', [{ item_id: '001', upc_code: '00042', on_hand: onHand }]),
  });
  assert.equal((await upload('11')).status, 200);
  createApp(db, options);
  assert.deepEqual((await app.executiveHealth()).weeks.at(-1), seeded);
  timestamp = '2026-12-13T06:00:00Z';
  assert.equal((await upload('12')).status, 200);
  const next = (await app.executiveHealth()).weeks.at(-1);
  assert.equal(next.weekStart, '2026-12-13');
  assert.equal(next.capture.byClass.A.atSafety, 1);
  assert.equal(next.capture.fromLoadedSnapshot, undefined);
});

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
