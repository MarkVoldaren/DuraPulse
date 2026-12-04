import { openDatabase } from '../server/database.js';
import { resolvePart } from '../server/queue-parts.js';
import { choosePartRoute } from '../server/queue-demand.js';
import { transaction } from '../server/queue-database.js';

// Description verified against DURAPULSEItemMasterListResults855.csv.
const db = openDatabase(process.env.DATABASE_PATH ?? '/data/durapulse.sqlite');
try {
  transaction(db, () => {
    const item = db.prepare('SELECT * FROM items WHERE item_id=?').get('208319');
    if (item?.upc_code !== '140-4183') throw new Error('Source item identity changed.');
    db.prepare('UPDATE items SET description=? WHERE item_id=?').run('Toro Logo [3.75 x 2.5] Decal RevA', item.item_id);
    const rows = db.prepare("SELECT r.*, s.routes FROM queue_rows r JOIN queue_sessions s ON s.id=r.session_id WHERE s.active=1 AND r.status='ACTIVE'").all();
    for (const row of rows) {
      const data = JSON.parse(row.data);
      if (data.itemId !== item.item_id) continue;
      const part = resolvePart(db, data.itemId, data.bomId, data.revisionId);
      const route = choosePartRoute(part, JSON.parse(row.routes)).route;
      const updated = { ...data, ...part, quantity: data.quantity, firstNeedDate: data.firstNeedDate, plants: data.plants };
      db.prepare('UPDATE queue_rows SET data=?,route_id=?,route_name=?,version=version+1 WHERE id=?').run(JSON.stringify(updated), route.id, route.name, row.id);
      db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(row.session_id);
      console.log(JSON.stringify({ partNumber: part.partNumber, revision: part.revision, route: route.name, warnings: part.warnings, quantity: updated.quantity }));
    }
  });
} finally { db.close(); }
