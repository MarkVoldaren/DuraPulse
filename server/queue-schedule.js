import { createHash } from 'node:crypto';
import { forecastShipment } from './toro-sales.js';
import { plantShippingRules } from './plant-shipping.js';
import { forecastStatus } from './toro-database.js';
import { getSummary } from './database.js';
import { resolvePart } from './queue-parts.js';
import { appendDemand, choosePartRoute } from './queue-demand.js';
import { addDays, businessDay, isoDate, parseSalesDate, weekday } from '../shared/sales-dates.js';

const key = value => String(value ?? '').trim().toUpperCase();
export function fourMonthsAfter(today) {
  const date = parseSalesDate(today);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 5, 0));
  return isoDate(new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), Math.min(date.getUTCDate(), last.getUTCDate()))));
}
function stock(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  if (value == null || !String(value).trim()) return 0;
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) throw new Error('Invalid On Hand or On Order.');
  const n = Number(text.replaceAll(',', ''));
  if (!Number.isFinite(n)) throw new Error('Invalid On Hand or On Order.');
  return Math.max(0, n);
}

// Fingerprint actual source rows as well as import markers: direct edits and
// dictionary changes must invalidate a preview too. No source data goes in tokens.
export function scheduleFingerprint(db, session, mode, today) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([session.id, session.version, session.routes, mode, today]));
  hash.update(JSON.stringify(plantShippingRules(db)));
  for (const query of ['SELECT * FROM items ORDER BY item_id',
    'SELECT * FROM bom_connectors ORDER BY item_id,bom_id',
    'SELECT * FROM bom_components ORDER BY row_id',
    'SELECT * FROM dictionary_entries ORDER BY type,part',
    'SELECT * FROM toro_demand ORDER BY customer_part_number,plant_id,forecast_date',
    'SELECT * FROM toro_import_status', 'SELECT * FROM import_summary', 'SELECT * FROM queue_routes']) {
    hash.update(query);
    for (const row of db.prepare(query).iterate()) hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}

function readForecastRequirements(db, today, { end, itemIds } = {}) {
  const rules = plantShippingRules(db);
  const indexes = [new Map(), new Map()], items = new Map();
  for (const item of db.prepare('SELECT * FROM items ORDER BY item_id').iterate()) {
    for (const [i, value] of [item.upc_code, item.item_name].entries()) {
      const k = key(value);
      if (k) indexes[i].set(k, [...(indexes[i].get(k) ?? []), item]);
    }
  }
  const shipments = new Map(), unmatched = new Map();
  for (const row of db.prepare('SELECT * FROM toro_demand ORDER BY forecast_date,plant_id,customer_part_number').iterate()) {
    const matches = indexes[0].get(key(row.customer_part_number)) ?? indexes[1].get(key(row.customer_part_number)) ?? [];
    if (matches.length !== 1) {
      const k = row.customer_part_number;
      const issue = unmatched.get(k) ?? { partNumber: k, reason: matches.length ? 'Ambiguous item match.' : 'No matching item.', quantity: 0 };
      issue.quantity += row.quantity; unmatched.set(k, issue); continue;
    }
    const item = matches[0];
    if (itemIds && !itemIds.has(item.item_id)) continue;
    if (!items.has(item.item_id)) items.set(item.item_id, { item, lines: [] });
    const cacheKey = JSON.stringify([row.plant_id, row.forecast_date]);
    if (!shipments.has(cacheKey)) shipments.set(cacheKey, forecastShipment(row.plant_id, row.forecast_date, today, { fallbackToJuarez: true, rules }));
    const shipment = shipments.get(cacheKey);
    const substituted = !shipment.date || shipment.date < today;
    const shipDate = substituted ? today : shipment.date;
    // Dates outside the quantity window cannot affect coverage within it.
    if (end && shipDate >= end) continue;
    items.get(item.item_id).lines.push({ plant: row.plant_id, sourcePartNumber: row.customer_part_number,
      deliveryDate: row.forecast_date, shipDate, quantity: row.quantity, substituted,
      ...(itemIds && { scheduledShipDate: shipment.date }),
      reasons: shipment.reasons, warnings: shipment.warnings });
  }
  return { items, issues: [...unmatched.values()] };
}

function applyForecastCoverage(lines, balance) {
  let firstUncovered = null, quantity = 0;
  lines.sort((a, b) => a.shipDate.localeCompare(b.shipDate) || a.plant.localeCompare(b.plant) || a.deliveryDate.localeCompare(b.deliveryDate));
  for (const line of lines) {
    line.coverageBefore = balance;
    line.covered = Math.min(balance, line.quantity);
    balance -= line.covered;
    line.uncovered = line.quantity - line.covered;
    line.coverageAfter = balance;
    if (line.uncovered > 0) {
      firstUncovered ??= line;
      quantity += line.uncovered;
    }
  }
  return { firstUncovered, quantity };
}

export function lockedAbcForecastDates(db, today, rowsByItem) {
  const limit = addDays(parseSalesDate(today), 20);
  const capDate = isoDate(weekday(limit) ? limit : businessDay(limit, -1));
  const dates = new Map();
  const fallback = { firstNeedDate: capDate, forecastDateReason: 'noUncoveredRequirement' };
  if (!rowsByItem.size || !forecastStatus(db).importedAt) return { dates, fallback };

  const { items } = readForecastRequirements(db, today, { itemIds: rowsByItem });
  for (const [itemId, { lines }] of items) {
    const { onHand, onOrder } = rowsByItem.get(itemId);
    const { firstUncovered } = applyForecastCoverage(lines, stock(onHand) + stock(onOrder));
    if (!firstUncovered) continue;
    const shipDate = parseSalesDate(firstUncovered.shipDate);
    const needDate = isoDate(weekday(shipDate) ? shipDate : businessDay(shipDate, 1));
    dates.set(itemId, {
      firstNeedDate: needDate > capDate ? capDate : needDate,
      forecastPlant: firstUncovered.plant,
      forecastShipDate: firstUncovered.scheduledShipDate,
      forecastDateReason: needDate > capDate ? 'capped' : firstUncovered.substituted ? 'urgent' : 'scheduled',
    });
  }
  return { dates, fallback };
}

export function schedulePreview(db, session, mode, today) {
  if (!['append', 'replace'].includes(mode)) throw new Error('Choose Append or Replace.');
  const forecast = forecastStatus(db);
  if (!forecast.importedAt) throw new Error('Import the Toro Daily Forecast before building the queue.');
  if (!db.prepare('SELECT 1 FROM items LIMIT 1').get()) throw new Error('Import the item master before building the queue.');
  const end = fourMonthsAfter(today), cutoff = isoDate(addDays(parseSalesDate(today), 28));
  const routes = JSON.parse(mode === 'replace' ? db.prepare('SELECT routes FROM queue_routes WHERE id=1').get().routes : session.routes);
  const existing = new Map(mode === 'append' ? db.prepare("SELECT * FROM queue_rows WHERE session_id=? AND status='ACTIVE'").all(session.id).map(row => [row.identity_key, row]) : []);
  const { items, issues } = readForecastRequirements(db, today, { end });
  const rows = [];
  for (const { item, lines } of items.values()) {
    if (!lines.length) continue;
    let part, onHand, onOrder;
    try {
      onHand = stock(item.on_hand); onOrder = stock(item.on_order);
      if (!Number.isFinite(onHand + onOrder)) throw new Error('Stock balance exceeds numeric limits.');
      part = resolvePart(db, item.item_id);
    } catch (error) { issues.push({ partNumber: item.upc_code || item.item_name, reason: error.message }); continue; }
    const { firstUncovered, quantity } = applyForecastCoverage(lines, onHand + onOrder);
    const firstNeedDate = firstUncovered?.shipDate ?? null;
    if (!Number.isFinite(quantity)) { issues.push({ partNumber: part.partNumber, reason: 'Demand exceeds numeric limits.' }); continue; }
    const eligible = quantity > 0 && firstNeedDate < cutoff;
    const current = existing.get(JSON.stringify([part.itemId, part.bomId, part.revisionId]));
    const route = current ? { id: current.route_id, name: current.route_name } : choosePartRoute(part, routes).route;
    rows.push({ itemId: item.item_id, bomId: part.bomId, revisionId: part.revisionId, partNumber: part.partNumber,
      revision: part.revision, routeId: route.id, routeName: route.name, onHand, onOrder,
      quantity, firstNeedDate, eligible, warnings: part.warnings, plants: [...new Set(lines.map(l => l.plant))], lines });
  }
  rows.sort((a, b) => (a.firstNeedDate ?? '9999').localeCompare(b.firstNeedDate ?? '9999') || a.partNumber.localeCompare(b.partNumber));
  const totalQuantity = rows.filter(r => r.eligible).reduce((n, r) => n + r.quantity, 0);
  if (!Number.isFinite(totalQuantity)) throw new Error('Total demand exceeds numeric limits.');
  return { mode, calculationDate: today, endDate: end, cutoffDate: cutoff, forecastImportedAt: forecast.importedAt,
    inventoryImportedAt: getSummary(db).importedAt, rows, issues,
    summary: { parts: rows.filter(r => r.eligible).length, quantity: totalQuantity,
      skipped: issues.length, substitutedDates: rows.reduce((n, r) => n + r.lines.filter(l => l.substituted).length, 0) } };
}

export function applySchedule(db, session, preview, buildId) {
  if (preview.mode === 'replace') {
    db.prepare("UPDATE queue_rows SET status='CLEARED',version=version+1 WHERE session_id=? AND status='ACTIVE'").run(session.id);
    const config = db.prepare('SELECT * FROM queue_routes WHERE id=1').get();
    db.prepare('UPDATE queue_sessions SET routes=?,route_version=?,version=version+1 WHERE id=?').run(config.routes, config.version, session.id);
    session = { ...session, routes: config.routes };
  }
  for (const row of preview.rows.filter(r => r.eligible)) {
    appendDemand(db, session, { itemId: row.itemId, bomId: row.bomId, revisionId: row.revisionId,
      quantity: row.quantity, firstNeedDate: row.firstNeedDate, plant: row.plants.join(' | '),
      source: { kind: 'schedule', key: `${buildId}:${row.itemId}`, buildId,
        calculationDate: preview.calculationDate, endDate: preview.endDate, forecastImportedAt: preview.forecastImportedAt,
        inventoryImportedAt: preview.inventoryImportedAt, onHand: row.onHand, onOrder: row.onOrder, lines: row.lines } });
  }
  // Empty Append still consumes its preview and invalidates concurrent builds.
  db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
  return { ...preview.summary, mode: preview.mode };
}
