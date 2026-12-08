import express from 'express';
import { forecastStatus } from './toro-database.js';
import { windomPreview } from './windom.js';
import { plants, plantShippingRules } from './plant-shipping.js';
import { chicagoDate, isoDate, parseSalesDate } from '../shared/sales-dates.js';
import { mondaysInMonth } from '../shared/toro-sales.js';
import { numberValue } from './abc-analysis.js';
import { salesOrdersStatus } from './sales-orders.js';
import { dictionaryEntries } from './dictionaries.js';
import { resolveMaterials } from './dictionary-logic.js';
import { PartSelectionError, partChoices, resolveBomComponents } from './queue-parts.js';

const forecastPlants = { '1002': 'windom', '1027': 'exmark', '1006': 'tomah',
  '1105': 'plymouth', '1034': 'intimidator', '1029': 'juarez1029', '1030': 'juarez1030' };

// A forecast has no sales-order identity: schedule each plant/date independently.
// Reuse the workbench preview so calendar, cutoff and carrier rules stay identical.
export function forecastShipment(plantId, deliveryDate, today, { fallbackToJuarez = false, rules } = {}) {
  const plantKey = Object.hasOwn(forecastPlants, plantId) ? forecastPlants[plantId] : fallbackToJuarez ? 'juarez1030' : null;
  if (!plantKey) return { date: null, reasons: [`No shipping rule for plant ${plantId}.`], warnings: [] };
  const plant = plants[plantKey];
  const preview = windomPreview([{ internal_id: 'forecast', line_id: '1', row_id: 1,
    name: plant.customer, status: 'Pending Approval', delivery_requested: deliveryDate,
    provenance: {}, proposed: {}, original: {} }], today, () => 'Forecast', plant, {}, rules?.[plantKey]);
  const order = preview.orders[0];
  const ship = parseSalesDate(order.lines[0].proposed.ship_date);
  return { date: !order.held && ship ? isoDate(ship) : null, reasons: order.reasons, warnings: order.warnings };
}

const key = value => String(value ?? '').trim().toUpperCase();
const plantByCustomer = new Map(Object.entries(forecastPlants).map(([id, plantKey]) => [key(plants[plantKey].customer), id]));

function topConstructionRevenue(db, skus) {
  const materials = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'dictionary_entries'").get()
    ? dictionaryEntries(db, 'material') : [];
  const byItem = new Map();
  const groups = new Map();
  function readConstruction(itemId) {
    const { item, boms } = partChoices(db, itemId);
    if (/OUTSOURCED/i.test(item.art_memo ?? '')) return { id: 'outsourced', name: 'OUTSOURCED' };
    try {
      const { components } = resolveBomComponents(db, boms);
      const { assignments } = resolveMaterials(components.map(component => component.component_name ?? ''), materials, []);
      const layers = Object.entries(assignments).filter(([, value]) => value?.trim());
      if (!layers.length) return null;
      return {
        id: JSON.stringify(layers.map(([type, value]) => [type, key(value).replace(/\s+/g, ' ')])),
        name: layers.map(([type, value]) => type === 'Material' ? value.trim() : `${type}: ${value.trim()}`).join(' | ')
      };
    } catch (error) {
      if (!(error instanceof PartSelectionError)) throw error;
      return null;
    }
  }
  for (const sku of skus) {
    if (sku.revenue <= 0) continue;
    if (!byItem.has(sku.itemId)) byItem.set(sku.itemId, readConstruction(sku.itemId));
    const construction = byItem.get(sku.itemId);
    if (!construction) continue;
    const { id, name } = construction;
    if (!groups.has(id)) groups.set(id, { id, label: name, revenue: 0, orderRevenue: 0 });
    const group = groups.get(id);
    group.revenue += sku.revenue;
    group.orderRevenue += sku.orderRevenue;
  }
  return [...groups.values()].sort((a, b) => b.revenue - a.revenue || a.label.localeCompare(b.label)).slice(0, 10);
}

export function readToroSales(db, filters = {}, now = new Date(), selection) {
  const useShipDates = filters.useShipDates === 'true';
  const rules = useShipDates ? plantShippingRules(db) : undefined;
  const calculationDate = chicagoDate(now);
  const reportDate = date => date && date < calculationDate ? calculationDate : date;
  const start = filters.start || null;
  const end = filters.end || null;
  const search = filters.search?.toLowerCase();
  for (const value of [start, end]) {
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw new Error('Choose valid forecast dates.');
  }
  if (start && end && start > end) throw new Error('Start date must be on or before end date.');
  const indexes = [new Map(), new Map()];
  for (const item of db.prepare('SELECT item_id, item_name, upc_code, base_price, description FROM items').all()) {
    const raw = item.base_price?.trim();
    const price = raw && /^(?:\$\s*)?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\.\d+)$/.test(raw) ? Number(raw.replace(/[$,\s]/g, '')) : null;
    item.basePrice = Number.isFinite(price) ? price : null;
    [item.upc_code, item.item_name].forEach((value, i) => {
      const normalized = key(value);
      if (normalized) indexes[i].set(normalized, [...(indexes[i].get(normalized) ?? []), item]);
    });
  }
  const forecastBounds = db.prepare('SELECT min(forecast_date) AS start, max(forecast_date) AS end FROM toro_demand').get();
  const bounds = { start: reportDate(forecastBounds.start), end: reportDate(forecastBounds.end) };
  const availablePlants = new Set(db.prepare('SELECT DISTINCT plant_id FROM toro_demand').all().map(row => row.plant_id));
  const salesOrdersImportedAt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sales_orders_status'").get()
    ? salesOrdersStatus(db).importedAt : null;
  const { importedAt } = forecastStatus(db);
  const excluded = new Set(selection?.importedAt === importedAt && selection?.salesOrdersImportedAt === salesOrdersImportedAt
    ? selection.excludedItemIds : []);
  const largeUnits = new Map();
  function collectLargeUnit(matches, sku) {
    const item = matches.length === 1 ? matches[0] : null;
    if (item?.basePrice > 10 && !largeUnits.has(item.item_id)) {
      largeUnits.set(item.item_id, { itemId: item.item_id, sku: item.upc_code?.trim() || sku,
        itemName: item.item_name, description: item.description, basePrice: item.basePrice });
    }
  }
  for (const { customer_part_number: sku } of db.prepare('SELECT DISTINCT customer_part_number FROM toro_demand ORDER BY customer_part_number').iterate()) {
    collectLargeUnit(indexes[0].get(key(sku)) ?? indexes[1].get(key(sku)) ?? [], sku);
  }
  const salesOrderIssues = [], salesRows = [];
  if (salesOrdersImportedAt) {
    const orders = db.prepare(`SELECT row_id, document_number, internal_id, line_id, name, status, item, upc_code,
      quantity, quantity_fulfilled_received, delivery_requested, ship_date FROM sales_orders ORDER BY row_id`);
    for (const order of orders.iterate()) {
      const plantId = plantByCustomer.get(key(order.name));
      if (!plantId || /closed|cancelled|canceled|^billed$/i.test(order.status?.trim() ?? '')) continue;
      const ordered = numberValue(order.quantity);
      const fulfilled = numberValue(order.quantity_fulfilled_received);
      const quantity = ordered !== null && fulfilled !== null && ordered >= 0 && fulfilled >= 0 ? ordered - fulfilled : null;
      if (quantity !== null && quantity <= 0) continue;
      const requested = order.delivery_requested?.trim();
      const shipDate = requested ? null : parseSalesDate(order.ship_date?.trim());
      const delivery = requested ? parseSalesDate(requested) : shipDate;
      const sku = order.upc_code?.trim() || order.item?.trim() || '';
      const matches = indexes[0].get(key(order.upc_code)) ?? indexes[1].get(key(order.item)) ?? [];
      const item = matches.length === 1 ? matches[0] : null;
      // A uniquely matched UPC lets orders imported by item name join the forecast SKU.
      const canonicalUpc = item?.upc_code?.trim();
      const part = canonicalUpc && indexes[0].get(key(canonicalUpc))?.length === 1 ? canonicalUpc : item?.item_name?.trim() || sku;
      collectLargeUnit(matches, part);
      availablePlants.add(plantId);
      if (quantity === null || !delivery) {
        if (filters.plant && filters.plant !== plantId) continue;
        if (search && !`${part} ${item?.item_name ?? order.item ?? ''}`.toLowerCase().includes(search)) continue;
        const reasons = [];
        if (quantity === null) reasons.push('Invalid ordered or fulfilled quantity.');
        if (!delivery) reasons.push(requested ? 'Invalid Delivery Requested.' : 'Delivery Requested is blank and Ship Date is missing or invalid.');
        salesOrderIssues.push({ rowId: order.row_id, order: order.document_number || order.internal_id || String(order.row_id),
          line: order.line_id, plant: plantId, sku: part, deliveryRequested: order.delivery_requested, reason: reasons.join(' ') });
        continue;
      }
      const deliveryDate = isoDate(delivery);
      const date = reportDate(deliveryDate);
      if (!bounds.start || date < bounds.start) bounds.start = date;
      if (!bounds.end || date > bounds.end) bounds.end = date;
      if (filters.plant && filters.plant !== plantId) continue;
      salesRows.push({ customer_part_number: part, plant_id: plantId, forecast_date: deliveryDate,
        quantity, matches, searchPart: order.item, usesOrderShipDate: Boolean(shipDate), isSalesOrder: true });
    }
  }
  const daily = new Map(), skus = new Map(), plants = new Map();
  const totals = { revenue: 0, quantity: 0, pricedQuantity: 0, unpricedQuantity: 0 };
  const shippingIssues = new Map(), shipmentCache = new Map();
  const accumulate = (target, quantity, revenue, priced) => {
    target.quantity += quantity; target.revenue += revenue;
    target.pricedQuantity += priced ? quantity : 0; target.unpricedQuantity += priced ? 0 : quantity;
  };
  const blank = () => ({ revenue: 0, quantity: 0, pricedQuantity: 0, unpricedQuantity: 0 });
  const withOrderBreakdown = () => ({ ...blank(), orderRevenue: 0, orderQuantity: 0 });
  const rows = db.prepare(`SELECT * FROM toro_demand WHERE (? = '' OR forecast_date >= ?) AND (? = '' OR forecast_date <= ?) AND (? = '' OR plant_id = ?) ORDER BY forecast_date`);
  // Today's bucket includes every earlier delivery date, even when filtered to today.
  const sourceStart = !useShipDates && start && start > calculationDate ? start : '';
  const sourceEnd = useShipDates ? '' : end ?? '';
  function* demandRows() {
    yield* rows.iterate(sourceStart, sourceStart, sourceEnd, sourceEnd, filters.plant || '', filters.plant || '');
    yield* salesRows;
  }
  for (const row of demandRows()) {
    const sku = row.customer_part_number;
    const matches = row.matches ?? indexes[0].get(key(sku)) ?? indexes[1].get(key(sku)) ?? [];
    const item = matches.length === 1 ? matches[0] : null;
    if (search && !`${sku} ${item?.item_name ?? row.searchPart ?? ''}`.toLowerCase().includes(search)) continue;
    const deliveryDate = row.forecast_date;
    let forecastDate = reportDate(deliveryDate);
    if (useShipDates && !row.usesOrderShipDate && deliveryDate >= calculationDate) {
      const cacheKey = JSON.stringify([row.plant_id, deliveryDate]);
      if (!shipmentCache.has(cacheKey)) shipmentCache.set(cacheKey, forecastShipment(row.plant_id, deliveryDate, calculationDate, { rules }));
      const shipment = shipmentCache.get(cacheKey);
      forecastDate = reportDate(shipment.date ?? (Object.hasOwn(forecastPlants, row.plant_id) ? calculationDate : deliveryDate));
      if (start && forecastDate < start || end && forecastDate > end) continue;
      for (const reason of [...shipment.reasons, ...shipment.warnings]) {
        const issueKey = JSON.stringify([row.plant_id, deliveryDate, reason]);
        const issue = shippingIssues.get(issueKey) ?? { plant: row.plant_id, deliveryDate, shipDate: forecastDate, reason, quantity: 0 };
        issue.quantity += row.quantity; shippingIssues.set(issueKey, issue);
      }
    }
    if (start && forecastDate < start || end && forecastDate > end) continue;
    const price = item?.basePrice ?? null;
    if (price > 10 && excluded.has(item.item_id)) continue;
    const priced = price !== null;
    const revenue = priced ? row.quantity * price : 0;
    const status = matches.length > 1 ? 'Ambiguous part match' : !item ? 'No matching part' : !priced ? 'Missing / invalid Base Price' : 'Priced';
    if (!daily.has(forecastDate)) daily.set(forecastDate, { date: forecastDate, ...withOrderBreakdown() });
    const skuKey = JSON.stringify([key(sku), item?.item_id ?? null, status]);
    if (!skus.has(skuKey)) skus.set(skuKey, { skuKey, sku, itemId: item?.item_id ?? null, itemName: item?.item_name ?? row.searchPart ?? '', basePrice: priced ? price : null, status, ...withOrderBreakdown() });
    if (!plants.has(row.plant_id)) plants.set(row.plant_id, { plant: row.plant_id, ...withOrderBreakdown() });
    const day = daily.get(forecastDate);
    const plant = plants.get(row.plant_id);
    const skuTotal = skus.get(skuKey);
    for (const target of [totals, day, skuTotal, plant]) accumulate(target, row.quantity, revenue, priced);
    if (row.isSalesOrder) {
      for (const target of [day, plant, skuTotal]) {
        target.orderRevenue += revenue;
        target.orderQuantity += row.quantity;
      }
    }
  }
  const dates = [...daily.keys()].sort();
  const constructions = topConstructionRevenue(db, skus.values());
  return { bounds, range: { start: start ?? (useShipDates ? dates[0] : bounds.start) ?? null, end: end ?? (useShipDates ? dates.at(-1) : bounds.end) ?? null }, useShipDates, calculationDate,
    shippingIssues: [...shippingIssues.values()], unscheduledQuantity: 0, importedAt,
    salesOrdersImportedAt, salesOrderIssues, availablePlants: [...availablePlants].sort(),
    largeUnits: [...largeUnits.values()].sort((a, b) => a.sku.localeCompare(b.sku) || a.itemId.localeCompare(b.itemId)),
    totals, daily: dates.map(date => daily.get(date)), skus: [...skus.values()].sort((a, b) => b.revenue - a.revenue || a.sku.localeCompare(b.sku)),
    plants: [...plants.values()].sort((a, b) => b.revenue - a.revenue), constructions };
}

export function addToroSalesRoutes(app, db, writeAccess) {
  db.exec(`CREATE TABLE IF NOT EXISTS toro_revenue_targets (
    month TEXT PRIMARY KEY,
    cents INTEGER NOT NULL CHECK (cents >= 0)
  ) STRICT`);
  const targets = db.prepare('SELECT month, cents FROM toro_revenue_targets ORDER BY month');
  const saveTarget = db.prepare(`INSERT INTO toro_revenue_targets (month, cents) VALUES (?, ?)
    ON CONFLICT(month) DO UPDATE SET cents = excluded.cents`);
  const removeTarget = db.prepare('DELETE FROM toro_revenue_targets WHERE month = ?');
  app.get('/api/toro-sales/targets', (req, res) => res.json(targets.all()));
  app.put('/api/toro-sales/targets/:month', writeAccess, express.json({ limit: '1kb' }), (req, res) => {
    const { month } = req.params;
    const cents = req.body?.cents;
    if (!mondaysInMonth(month) || (cents !== null && (!Number.isSafeInteger(cents) || cents < 0))) {
      return res.status(400).json({ error: 'Choose a valid month and enter a nonnegative USD amount with up to two decimal places.' });
    }
    if (cents === null) removeTarget.run(month);
    else saveTarget.run(month, cents);
    res.json({ month, cents });
  });

  const respond = (res, input, selection) => {
    const filters = Object.fromEntries(['start', 'end', 'plant', 'search', 'useShipDates'].map(k => [k, typeof input?.[k] === 'string' ? input[k].trim() : '']));
    try { res.json(readToroSales(db, filters, undefined, selection)); }
    catch (error) { if (/Choose valid|Start date/.test(error.message)) return res.status(400).json({ error: error.message }); throw error; }
  };
  app.get('/api/toro-sales', (req, res) => respond(res, req.query));
  app.post('/api/toro-sales', express.json({ limit: '1mb' }), (req, res) => {
    const { filters, excludedItemIds, importedAt, salesOrdersImportedAt } = req.body ?? {};
    if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      !Array.isArray(excludedItemIds) || !excludedItemIds.every(id => typeof id === 'string') ||
      ![importedAt, salesOrdersImportedAt].every(value => value === null || typeof value === 'string')) {
      return res.status(400).json({ error: 'Invalid sales forecast filters or Large Units selection.' });
    }
    respond(res, filters, { excludedItemIds, importedAt, salesOrdersImportedAt });
  });
}
