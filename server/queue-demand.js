import { resolvePart } from './queue-parts.js';
import { id, now } from './queue-database.js';
import { evaluateRoute, positive, validDate } from '../shared/queue.js';

// Scheduling adapters will resolve their source rows into this contract.
// No workbook/file-specific demand or coverage rules belong in the queue engine.
export function normalizeDemand(raw) {
  if (!raw || typeof raw.itemId !== 'string' || !positive(raw.quantity) || !validDate(raw.firstNeedDate) ||
      !raw.source || typeof raw.source.kind !== 'string' || !raw.source.kind.trim() || typeof raw.source.key !== 'string' || !raw.source.key.trim()) {
    throw new Error('Choose an item, positive quantity, valid first-need date, and source identity.');
  }
  return { itemId: raw.itemId, bomId: raw.bomId || undefined, revisionId: raw.revisionId || undefined,
    quantity: raw.quantity, firstNeedDate: raw.firstNeedDate, plant: typeof raw.plant === 'string' ? raw.plant.trim() || null : null,
    source: { ...raw.source } };
}
export function choosePartRoute(part, routes) {
  return evaluateRoute(part, routes);
}
// Caller holds the write transaction and has checked the active session version.
export function appendDemand(db, session, raw) {
  const demand = normalizeDemand(raw);
  const part = resolvePart(db, demand.itemId, demand.bomId, demand.revisionId);
  const identity = JSON.stringify([part.itemId, part.bomId, part.revisionId]);
  const row = db.prepare("SELECT * FROM queue_rows WHERE session_id=? AND identity_key=? AND status='ACTIVE'").get(session.id, identity);
  const route = choosePartRoute(part, JSON.parse(session.routes)).route;
  const rowId = row?.id ?? id();
  const data = row ? JSON.parse(row.data) : part;
  data.quantity = (data.quantity ?? 0) + demand.quantity;
  if (!Number.isFinite(data.quantity)) throw new Error('The accumulated quantity is too large.');
  data.firstNeedDate = [data.firstNeedDate, demand.firstNeedDate].filter(Boolean).sort()[0];
  const plants = new Set([...(data.plants ? data.plants.split(' | ') : []), ...(demand.plant ? demand.plant.split(' | ') : [])]);
  data.plants = [...plants].join(' | ') || null;
  if (row) db.prepare('UPDATE queue_rows SET data=?,version=version+1 WHERE id=?').run(JSON.stringify(data), rowId);
  else db.prepare("INSERT INTO queue_rows(id,session_id,route_id,route_name,identity_key,status,data,created_at) VALUES(?,?,?,?,?,'ACTIVE',?,?)").run(rowId, session.id, route.id, route.name, identity, JSON.stringify(data), now());
  db.prepare('INSERT INTO queue_demands VALUES(?,?,?,?,?,?,?)').run(id(), session.id, rowId, demand.quantity, demand.firstNeedDate, JSON.stringify({ ...demand.source, itemId: part.itemId, bomId: part.bomId, revisionId: part.revisionId, plant: demand.plant }), now());
  db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
  return { rowId, outcome: row ? 'updated' : 'created', routeName: row?.route_name ?? route.name };
}
