import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { salesOrders } from '../server/sales-orders.js';

test('hosted sales order uploads and Workbench actions require a session and the site origin', async t => {
  const db = openDatabase(':memory:');
  const app = createApp(db, { siteAccess: { password: 'test-password', sessionKey: 'test-key' } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); db.close(); });
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  const base = `http://${host}`;
  const login = await fetch(`${base}/sign-in`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ password: 'test-password' }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const columns = Object.values(salesOrders.columns);
  const row = ['11/2/2026', '001DM', '000123', '01', 'Customer', 'Part A', '50.00', '0', 'St. Paul', '00042', 'Address', 'UPS', 'Pending Fulfillment', 'Work Order #001', '', '11/3/2026', 'Memo'];
  const csv = [columns.join(','), row.join(',')].join('\n');
  const upload = headers => {
    const body = new FormData();
    body.set('salesOrders', new Blob([csv]), 'orders.csv');
    return fetch(`${base}/api/sales-orders/import`, { method: 'POST', headers, body });
  };
  assert.equal((await upload({ origin: `https://${host}` })).status, 401);
  assert.equal((await upload({ cookie, origin: 'https://example.org' })).status, 403);
  assert.equal((await upload({ cookie })).status, 403);
  const result = await upload({ cookie, origin: `https://${host}` });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).rowCount, 1);

  const readQueue = async () => (await fetch(`${base}/api/sales-orders/queue`, { headers: { cookie } })).json();
  const queue = await readQueue();
  const draft = { revision: queue.revision, rowId: queue.rows[0].row_id, field: 'ship_date', value: '11/4/2026' };
  const post = (path, body, headers) => fetch(`${base}/api/sales-orders/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const siteHeaders = { cookie, origin: `https://${host}` };
  assert.equal((await post('draft', draft, { origin: siteHeaders.origin })).status, 401);
  assert.equal((await post('draft', draft, { cookie, origin: 'https://example.org' })).status, 403);
  assert.equal((await post('draft', draft, { cookie })).status, 403);
  assert.deepEqual((await readQueue()).rows[0].proposed, {});
  assert.equal((await post('draft', draft, siteHeaders)).status, 200);
  const updated = await readQueue();
  assert.equal(updated.rows[0].proposed.ship_date, '11/4/2026');
  assert.equal((await post('windom/preview', { revision: updated.revision }, siteHeaders)).status, 200);
  assert.equal((await post('reset', { revision: updated.revision }, siteHeaders)).status, 200);
  assert.deepEqual((await readQueue()).rows[0].proposed, {});
});

test('sales orders preserve all fields and duplicates, replace independently, and roll back failures', async t => {
  const db = openDatabase(':memory:');
  const server = createApp(db).listen(0, '127.0.0.1');
  t.after(() => { server.close(); db.close(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/sales-orders`;
  const status = async () => (await fetch(base)).json();
  const upload = (csv, options = {}) => {
    const body = new FormData();
    body.set('salesOrders', new Blob([csv]), 'orders.csv');
    return fetch(`${base}/import`, { method: 'POST', body, ...options });
  };
  const columns = Object.keys(salesOrders.columns);
  const values = ['11/2/2026', '001DM', '000123', '01', 'Customer, "A"\nReceiving', 'Part A', '50.00', '0', 'St. Paul', '00042', 'Address', 'UPS', 'Pending Fulfillment', 'Work Order #001', '', '11/3/2026', 'Memo, "quoted"\nTwo lines'];
  const escape = value => `"${value.replaceAll('"', '""')}"`;
  const header = Object.values(salesOrders.columns).map(escape).join(',');
  const row = values.map(escape).join(',');
  assert.equal((await status()).importedAt, null);
  db.exec("INSERT INTO items (item_id) VALUES ('keep')");
  assert.equal((await upload(`\uFEFF${header}\r\n${row}\r\n${row}`)).status, 200);
  const old = await status();
  assert.equal(old.rowCount, 2);
  const stored = db.prepare('SELECT * FROM sales_orders ORDER BY row_id').all();
  for (const record of stored) {
    assert.deepEqual(columns.map(column => record[column]), values.map(value => value === '' ? null : value));
  }
  for (const csv of [header, `wrong\nvalue`, `${header}\n"unclosed`]) {
    assert.equal((await upload(csv)).status, 400);
    assert.deepEqual(await status(), old);
  }
  assert.equal((await upload(`${header}\n${row}`, { headers: { Origin: 'https://example.org' } })).status, 403);
  db.exec(`CREATE TRIGGER reject_sales BEFORE INSERT ON sales_orders BEGIN SELECT RAISE(ABORT, 'Forced failure'); END`);
  assert.equal((await upload(`${header}\n${row}`)).status, 500);
  assert.deepEqual(await status(), old);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sales_orders').get().n, 2);
  db.exec('DROP TRIGGER reject_sales');
  assert.equal((await upload(`${header}\n${row}`)).status, 200);
  assert.equal((await status()).rowCount, 1);
  assert.equal(db.prepare('SELECT item_id FROM items').get().item_id, 'keep');
});
