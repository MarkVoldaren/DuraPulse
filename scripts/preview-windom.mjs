import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { salesOrders } from '../server/sales-orders.js';
import { WINDOM } from '../server/windom.js';

// Isolated, disposable UI fixture. Never opens the live database.
const db = openDatabase(':memory:');
const app = createApp(db, { salesClock: () => new Date('2026-11-19T16:00:00Z') });
const columns = Object.keys(salesOrders.columns);
const insert = db.prepare(`INSERT INTO sales_orders (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
for (const [id, line, delivery, upc] of [['DEMO-TRUCK', '1', '11/30/2026', '104-label'], ['DEMO-TRUCK', '2', '12/10/2026', '105-label'], ['DEMO-UPS', '1', '11/23/2026', '125-label'], ['DEMO-HELD', '1', '11/30/2026', '122-label']]) {
  const row = { internal_id: id, document_number: id, line_id: line, name: WINDOM, status: 'Pending Approval', ship_date: '11/18/2026', delivery_requested: delivery,
    upc_code: upc, item: `Demo ${upc}`, ship_via: 'UPS Ground', quantity: '100', memo_main: 'Isolated UI test data — calculation date November 19, 2026.' };
  insert.run(...columns.map(c => row[c] ?? null));
}
db.exec('UPDATE sales_format SET version=2');
db.prepare('INSERT OR REPLACE INTO sales_orders_status VALUES(1,?,4)').run(new Date().toISOString());
const port = Number(process.env.PORT ?? 3103);
const server = app.listen(port, '127.0.0.1', () => console.log(`Isolated Windom preview: http://127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.close(); server.closeAllConnections(); db.close(); process.exit(0); });
