import { readFileSync } from 'node:fs';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { activeSession, transaction } from '../server/queue-database.js';
import { appendDemand } from '../server/queue-demand.js';
import { centralToday } from '../shared/queue.js';
import { addDays, isoDate, parseSalesDate } from '../shared/sales-dates.js';

// Disposable preview: never opens or changes the live SQLite volume.
const db = openDatabase(':memory:');
const app = createApp(db);
const fixture = JSON.parse(readFileSync(new URL('../test/fixtures/production-queue.json', import.meta.url), 'utf8'));
for (const row of [fixture.material, fixture.laminate]) db.prepare('INSERT OR REPLACE INTO dictionary_entries VALUES(?,?,?)').run('material', row[0].toLowerCase(), JSON.stringify(row));
const routes = db.prepare('SELECT routes FROM queue_routes WHERE id=1').get().routes;
db.prepare('UPDATE queue_sessions SET label=? WHERE active=1').run(fixture.label);
transaction(db, () => {
  for (let i = 1; i <= fixture.rows; i++) {
    const itemId = `demo-${i}`;
    db.prepare('INSERT INTO items(item_id,item_name,upc_code,label_length,label_width,colors,cutouts,base_price,on_hand,on_order) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(itemId, `Demo label ${i} RevA`, `DEMO-${String(i).padStart(3, '0')}`, '2', '3', i % 2 ? 'black' : 'white', '2', '1.25', '0', '0');
    db.prepare('UPDATE items SET description=? WHERE item_id=?').run(`Demo label ${i} RevA`, itemId);
    db.prepare('INSERT INTO bom_connectors VALUES(?,?,?,?,?)').run(itemId, 'Demo', itemId, 'Demo production BOM', 'Yes');
    for (const [index, row] of [fixture.material, fixture.laminate].entries()) db.prepare('INSERT INTO bom_components(bom_id,revision_id,component_id,component_name) VALUES(?,?,?,?)').run(itemId, 'demo-r1', String(index), row[0]);
    appendDemand(db, activeSession(db), { itemId, quantity: fixture.quantity, firstNeedDate: fixture.firstNeedDate, source: { kind: 'fixture', key: itemId } });
  }
  db.prepare('INSERT INTO items(item_id,item_name,upc_code) VALUES(?,?,?)').run('demo-incomplete', 'Demo missing data', 'DEMO-MISSING');
  appendDemand(db, activeSession(db), { itemId: 'demo-incomplete', quantity: 10, firstNeedDate: fixture.firstNeedDate, source: { kind: 'fixture', key: 'incomplete' } });
});
const today = centralToday();
const delivery = isoDate(addDays(parseSalesDate(today), 16));
db.prepare('INSERT INTO toro_import_status VALUES(1,?,?,?)').run(new Date().toISOString(), fixture.rows, fixture.rows * 2 + 1);
for (let i = 1; i <= fixture.rows; i++) {
  const part = `DEMO-${String(i).padStart(3, '0')}`;
  db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)').run(part, '1002', delivery, 100);
  db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)').run(part, '9999', delivery, 50);
}
db.prepare('INSERT INTO toro_demand VALUES(?,?,?,?)').run('MISSING-SOURCE', '1002', delivery, 5);
const port = Number(process.env.PORT ?? 3102);
const server = app.listen(port, '127.0.0.1', () => console.log(`Isolated queue preview on http://127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.close(); server.closeAllConnections(); db.close(); process.exit(0); });
