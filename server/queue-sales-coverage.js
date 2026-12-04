import { addDays, isoDate, parseSalesDate } from '../shared/sales-dates.js';
import { numberValue } from './abc-analysis.js';
import { appendDemand } from './queue-demand.js';
import { resolvePart } from './queue-parts.js';
import { salesOrdersStatus } from './sales-orders.js';
import { dictionaryEntries } from './dictionaries.js';

const coverageSources = { toro: 'toroSalesCoverage', 'bush-hog': 'bushHogSalesCoverage' };
const key = value => String(value ?? '').trim().toUpperCase();

export function salesCoveragePreview(db, session, today, scope = 'toro') {
  if (!Object.hasOwn(coverageSources, scope)) throw new Error('Select Toro or Bush Hog sales coverage.');
  const kind = coverageSources[scope], bushHog = scope === 'bush-hog';
  const label = bushHog ? 'Bush Hog' : 'Toro';
  const source = salesOrdersStatus(db);
  if (!source.importedAt) throw new Error(`Import Sales Orders before checking ${label} coverage.`);
  const endDate = bushHog ? null : isoDate(addDays(parseSalesDate(today), 28));
  const items = db.prepare('SELECT * FROM items ORDER BY item_id').all();
  if (!items.length) throw new Error(`Import the parts database before checking ${label} coverage.`);
  const byUpc = Map.groupBy(items, item => key(item.upc_code));
  const byName = Map.groupBy(items, item => key(item.item_name));
  const issues = [], requirements = new Map(), blockedItems = new Set();
  const dictionary = new Map(), stockingByItem = new Map();
  if (bushHog) {
    for (const [part, runQty] of dictionaryEntries(db, 'bush-hog')) {
      const entry = { part, runQty: numberValue(runQty) };
      dictionary.set(key(part), entry);
      for (const item of byName.get(key(part)) ?? byUpc.get(key(part)) ?? []) {
        const entries = stockingByItem.get(item.item_id) ?? [];
        entries.push(entry);
        stockingByItem.set(item.item_id, entries);
      }
    }
  }
  for (const order of db.prepare('SELECT * FROM sales_orders ORDER BY row_id').iterate()) {
    if (/closed|cancelled|canceled|^billed$/i.test(order.status?.trim() ?? '')) continue;
    if (!bushHog && !/^Toro Company(?:\s*:|\s*$)/i.test(order.name?.trim() ?? '')) continue;
    const upcMatches = (key(order.upc_code) && byUpc.get(key(order.upc_code))) || null;
    const nameMatches = (key(order.item) && byName.get(key(order.item))) || null;
    const matches = (bushHog ? nameMatches ?? upcMatches : upcMatches ?? nameMatches) ?? [];
    if (bushHog && !matches.some(item => stockingByItem.has(item.item_id)) &&
        !dictionary.has(key(order.item)) && !dictionary.has(key(order.upc_code))) continue;
    const partNumber = order.upc_code?.trim() || order.item?.trim() || '';
    const issue = reason => issues.push({ order: order.document_number || order.internal_id || String(order.row_id), partNumber, reason });
    const quantity = numberValue(order.quantity);
    const fulfilled = numberValue(order.quantity_fulfilled_received);
    if (quantity !== null && fulfilled !== null && quantity <= fulfilled) continue;
    const pendingApproval = key(order.status) === 'PENDING APPROVAL';
    const needDate = parseSalesDate((pendingApproval ? order.delivery_requested : order.ship_date)?.trim());
    const deliveryDate = needDate && isoDate(needDate);
    if (!bushHog && deliveryDate && deliveryDate >= endDate) continue;
    if (!deliveryDate || quantity === null || fulfilled === null || fulfilled < 0 || matches.length !== 1) {
      for (const item of matches) blockedItems.add(item.item_id);
      const dateIssue = pendingApproval ? 'Missing or invalid Delivery Requested.' : 'Missing or invalid Ship Date.';
      issue(!deliveryDate ? dateIssue : quantity === null || fulfilled === null || fulfilled < 0 ? 'Invalid ordered or fulfilled quantity.' : matches.length ? 'Ambiguous item match.' : 'No matching item.');
      continue;
    }
    const item = matches[0];
    if (bushHog && !stockingByItem.has(item.item_id)) {
      issue('Sales order item does not match the dictionary part.');
      blockedItems.add(item.item_id);
      continue;
    }
    if (!requirements.has(item.item_id)) requirements.set(item.item_id, { item, lines: [] });
    requirements.get(item.item_id).lines.push({ deliveryDate, quantity: quantity - fulfilled, customer: order.name });
  }

  const activeRows = db.prepare("SELECT id,identity_key,data FROM queue_rows WHERE session_id=? AND status='ACTIVE' ORDER BY id").all(session.id);
  const demandsByRow = Map.groupBy(db.prepare(`SELECT d.id,d.row_id,d.first_need,d.quantity,json_extract(d.source,'$.kind') kind
    FROM queue_demands d JOIN queue_rows r ON r.id=d.row_id WHERE r.session_id=? AND r.status='ACTIVE'
    ORDER BY d.first_need,d.id`).all(session.id), demand => demand.row_id);
  const byIdentity = new Map(activeRows.map(row => [row.identity_key, row]));
  const updates = new Map(), rows = [];
  for (const { item, lines } of requirements.values()) {
    const stocking = stockingByItem.get(item.item_id) ?? [];
    const partNumber = stocking[0]?.part ?? (item.upc_code || item.item_name);
    const runQty = stocking[0]?.runQty;
    if (blockedItems.has(item.item_id)) continue;
    let part, onHand, wip;
    try {
      if (bushHog && (stocking.length !== 1 || runQty === null || runQty < 0)) {
        throw new Error(stocking.length > 1 ? 'Multiple Bush Hog dictionary entries match this item.' : 'Enter a valid Bush Hog Run Qty.');
      }
      onHand = readStock(item.on_hand, bushHog);
      wip = readStock(item.on_order);
      part = resolvePart(db, item.item_id);
    } catch (error) {
      blockedItems.add(item.item_id);
      issues.push({ partNumber, reason: error.message });
      continue;
    }
    const identity = JSON.stringify([part.itemId, part.bomId, part.revisionId]);
    const row = byIdentity.get(identity);
    const queued = bushHog ? [] : (demandsByRow.get(row?.id) ?? []).filter(demand => demand.kind !== kind);
    const previous = (demandsByRow.get(row?.id) ?? []).filter(demand => demand.kind === kind);
    let stock = Math.max(0, onHand + wip), availableQueue = 0, nextQueued = 0, demand = 0, stockShortage = 0, quantity = 0, firstNeedDate = null;
    const customers = new Set();
    for (const line of lines.sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate))) {
      demand += line.quantity;
      const covered = Math.min(stock, line.quantity);
      stock -= covered;
      const shortage = line.quantity - covered;
      stockShortage += shortage;
      while (nextQueued < queued.length && queued[nextQueued].first_need <= line.deliveryDate) availableQueue += queued[nextQueued++].quantity;
      const planned = Math.min(availableQueue, shortage);
      availableQueue -= planned;
      if (shortage > planned) {
        firstNeedDate ??= line.deliveryDate;
        quantity += shortage - planned;
        customers.add(line.customer);
      }
    }
    if (bushHog && quantity > 0) quantity = Math.max(quantity, runQty);
    rows.push({ partNumber, itemId: part.itemId, demand, onHand, wip, stockShortage, quantity, firstNeedDate, runQty });
    if (quantity || previous.length) {
      updates.set(identity, { rowId: row?.id, itemId: part.itemId, bomId: part.bomId, revisionId: part.revisionId,
        quantity, firstNeedDate, plant: [...customers].join(' | '), previous });
    }
  }
  for (const row of activeRows) {
    if (updates.has(row.identity_key) || blockedItems.has(JSON.parse(row.data).itemId)) continue;
    const previous = (demandsByRow.get(row.id) ?? []).filter(demand => demand.kind === kind);
    if (previous.length) updates.set(row.identity_key, { rowId: row.id, quantity: 0, previous });
  }
  const changes = [...updates.values()].filter(({ previous, quantity, firstNeedDate }) =>
    previous.length !== 1 || previous[0].quantity !== quantity || previous[0].first_need !== firstNeedDate);
  return { scope, today, endDate, importedAt: source.importedAt, rows, issues, changes };
}

function readStock(value, allowNegative = false) {
  if (!String(value ?? '').trim()) return 0;
  const stock = numberValue(value);
  if (stock === null) throw new Error('Invalid On Hand or On Order.');
  return allowNegative ? stock : Math.max(0, stock);
}

export function applySalesCoverage(db, session, preview, requestId) {
  const kind = coverageSources[preview.scope];
  const remove = db.prepare('DELETE FROM queue_demands WHERE id=?');
  let added = 0;
  for (const change of preview.changes) {
    for (const demand of change.previous) remove.run(demand.id);
    if (change.rowId && change.previous.length) {
      const remaining = db.prepare('SELECT sum(quantity) quantity,min(first_need) date FROM queue_demands WHERE row_id=?').get(change.rowId);
      const data = JSON.parse(db.prepare('SELECT data FROM queue_rows WHERE id=?').get(change.rowId).data);
      data.quantity = remaining.quantity ?? 0;
      data.firstNeedDate = remaining.date;
      // Keep the active row and its route when replacing its only demand.
      const status = data.quantity || change.quantity ? 'ACTIVE' : 'CLEARED';
      db.prepare('UPDATE queue_rows SET data=?,status=?,version=version+1 WHERE id=?').run(JSON.stringify(data),status,change.rowId);
    }
    if (change.quantity) {
      appendDemand(db, session, { ...change, source: { kind, key: requestId } });
      added += change.quantity;
    }
  }
  if (preview.changes.length) db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
  return { changed: preview.changes.length, quantity: added, issues: preview.issues.length };
}
