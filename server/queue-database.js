import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { evaluateRoute, routingPart, validateRoutes } from '../shared/queue.js';
import { abcAnalysis, lockedAnalysis } from './abc-analysis.js';
import { abcKey, selectedSnapshot } from './abc-store.js';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}
export function createQueueSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_routes (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, routes TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS queue_sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, active INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, routes TEXT NOT NULL, route_version INTEGER NOT NULL, created_at TEXT NOT NULL) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_queue ON queue_sessions(active) WHERE active=1;
    CREATE TABLE IF NOT EXISTS queue_rows (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, route_id TEXT NOT NULL, route_name TEXT NOT NULL, identity_key TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('ACTIVE','EXPORTED','CLEARED')), version INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS queue_rows_session ON queue_rows(session_id, status, route_id);
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_part ON queue_rows(session_id, identity_key) WHERE status='ACTIVE';
    CREATE TABLE IF NOT EXISTS queue_demands (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, row_id TEXT NOT NULL, quantity REAL NOT NULL, first_need TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS queue_demands_row ON queue_demands(row_id);
    CREATE TABLE IF NOT EXISTS queue_exports (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, route_id TEXT NOT NULL, route_name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('COMBO','MANUAL')), state TEXT NOT NULL CHECK(state IN ('OPEN','FINALIZED','RESTORED')), created_at TEXT NOT NULL, export_date TEXT, net_suite_url TEXT, finalized_at TEXT, restored_at TEXT, inputs TEXT, metrics TEXT, xlsx BLOB, csv BLOB) STRICT;
    CREATE TABLE IF NOT EXISTS queue_export_rows (batch_id TEXT NOT NULL, row_id TEXT NOT NULL, identity_key TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(batch_id,row_id)) STRICT;
    CREATE TABLE IF NOT EXISTS queue_requests (request_key TEXT PRIMARY KEY, action TEXT NOT NULL, payload TEXT NOT NULL, response TEXT NOT NULL) STRICT;
  `);
  const routes = validateRoutes(JSON.parse(readFileSync(new URL('./queue-route-seeds.json', import.meta.url), 'utf8')));
  db.prepare('INSERT OR IGNORE INTO queue_routes VALUES(1,1,?)').run(JSON.stringify(routes));
  transaction(db, () => {
    if (!activeSession(db)) {
      const config = db.prepare('SELECT * FROM queue_routes WHERE id=1').get();
      db.prepare('INSERT INTO queue_sessions(id,label,active,routes,route_version,created_at) VALUES(?,?,1,?,?,?)').run(id(), 'Production queue', config.routes, config.version, now());
    }
    const session = activeSession(db);
    const activeRoutes = JSON.parse(session.routes);
    const rows = db.prepare("SELECT * FROM queue_rows WHERE session_id=? AND status='ACTIVE' AND json_extract(data,'$.revision') IS NULL").all(session.id);
    const update = db.prepare('UPDATE queue_rows SET data=?,route_id=?,route_name=?,version=version+1 WHERE id=?');
    let changed = false;
    for (const row of rows) {
      const data = JSON.parse(row.data);
      const refreshed = routingPart(data);
      if (data.missingInformationCount === refreshed.missingInformationCount && data.needsInfo === refreshed.needsInfo) continue;
      const route = row.route_id === 'need-more-info' ? evaluateRoute(refreshed, activeRoutes).route : { id: row.route_id, name: row.route_name };
      update.run(JSON.stringify(refreshed), route.id, route.name, row.id);
      changed = true;
    }
    if (changed) db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
    // Keep exported rows and their requirement history available for restoration.
    db.exec(`DELETE FROM queue_demands WHERE row_id IN (SELECT r.id FROM queue_rows r JOIN queue_sessions s ON s.id=r.session_id WHERE s.active=0 AND NOT EXISTS (SELECT 1 FROM queue_export_rows e WHERE e.row_id=r.id));
      DELETE FROM queue_rows WHERE session_id IN (SELECT id FROM queue_sessions WHERE active=0) AND NOT EXISTS (SELECT 1 FROM queue_export_rows e WHERE e.row_id=queue_rows.id);
      DELETE FROM queue_sessions WHERE active=0 AND NOT EXISTS (SELECT 1 FROM queue_rows r WHERE r.session_id=queue_sessions.id) AND NOT EXISTS (SELECT 1 FROM queue_exports e WHERE e.session_id=queue_sessions.id);`);
  });
}
export function activeSession(db) { return db.prepare('SELECT * FROM queue_sessions WHERE active=1').get() ?? null; }
export function rowView(row) { return { ...JSON.parse(row.data), id: row.id, routeId: row.route_id, routeName: row.route_name, version: row.version, status: row.status }; }
export function sessionView(session) { return session ? { id: session.id, label: session.label, version: session.version, createdAt: session.created_at, routeVersion: session.route_version } : null; }
export function queueState(db, today) {
  const session = activeSession(db);
  const routes = session ? JSON.parse(session.routes) : JSON.parse(db.prepare('SELECT routes FROM queue_routes WHERE id=1').get().routes);
  const rows = session ? db.prepare("SELECT * FROM queue_rows WHERE session_id=? AND status='ACTIVE' ORDER BY created_at,id").all(session.id).map(rowView) : [];
  const statuses = new Map();
  const lockedStocks = new Map();
  if (rows.length && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='abc_snapshots'").get()) {
    const snapshot = selectedSnapshot(db);
    const partKeys = new Set(rows.map(row => abcKey(row.partNumber)));
    const locked = snapshot ? lockedAnalysis(db, abcAnalysis(db, today), snapshot.id, partKeys).rows : [];
    for (const row of locked) {
      const { abcClass, availableSupply, onOrder, safetyStock, reorderPoint, onHand, openOrders, yearlyPlanTotal, isHeld } = row;
      const partKey = abcKey(row.partNumber);
      const supply = Number.isFinite(availableSupply) && Number.isFinite(onOrder) ? availableSupply + onOrder : null;
      lockedStocks.set(partKey, { abcClass, availableSupply, onOrder, safetyStock, reorderPoint, onHand, openOrders, yearlyPlanTotal,
        reorderShortage: supply != null && Number.isFinite(reorderPoint) ? Math.max(0, reorderPoint - supply) : null,
        safetyShortage: supply != null && Number.isFinite(safetyStock) ? Math.max(0, safetyStock - supply) : null });
      if (isHeld || !['A', 'B', 'C'].includes(abcClass) || supply == null) continue;
      if (Number.isFinite(safetyStock) && supply < safetyStock) statuses.set(partKey, 'SS');
      else if (Number.isFinite(reorderPoint) && supply < reorderPoint) statuses.set(partKey, 'RP');
    }
  }
  for (const row of rows) {
    const partKey = abcKey(row.partNumber);
    row.stockStatus = statuses.get(partKey) ?? null;
    row.lockedStock = lockedStocks.get(partKey) ?? null;
  }
  return { session: sessionView(session), routes: routes.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)).map(route => {
    const parts = rows.filter(row => row.routeId === route.id);
    return { ...route, count: parts.length, safetyStockCount: parts.filter(row => row.stockStatus === 'SS').length,
      reorderPointCount: parts.filter(row => row.stockStatus === 'RP').length,
      earliestNeed: parts.map(row => row.firstNeedDate).filter(Boolean).sort()[0] ?? null };
  }), rows };
}
