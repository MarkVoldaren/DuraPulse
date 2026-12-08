import express from 'express';
import JSZip from 'jszip';
import { createHash, randomUUID } from 'node:crypto';
import { csv, dictionaryEntries } from './dictionaries.js';
import { shipViaOptions, toroShipmentMethod } from '../shared/ship-via.js';
import { parseSalesDate, formatSalesDate, isoDate } from '../shared/sales-dates.js';
import { addWindomRoutes, invalidateWindom, plants } from './windom.js';
import { toroShipmentCustomer, unknownDesignation } from '../shared/sales-customers.js';

export const editableFields = ['toro_prod_line', 'ship_date', 'ship_via'];
const importMemo = 'Updated Via DuraPulse Import';
function appendMemo(memo, note) {
  if (memo.split(/\r?\n/).some(line => line.trim() === note)) return memo;
  return memo ? `${memo}${/[\r\n]$/.test(memo) ? '' : '\n'}${note}` : note;
}
export function createWorkbench(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sales_drafts (row_id INTEGER NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(row_id, field)) STRICT;
    CREATE TABLE IF NOT EXISTS sales_revision (id INTEGER PRIMARY KEY CHECK(id = 1), revision TEXT NOT NULL) STRICT`);
  db.prepare('INSERT OR IGNORE INTO sales_revision VALUES (1, ?)').run(randomUUID());
  if (!db.prepare('PRAGMA table_info(sales_drafts)').all().some(c => c.name === 'source')) db.exec("ALTER TABLE sales_drafts ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  db.exec(`CREATE TABLE IF NOT EXISTS windom_orders (internal_id TEXT PRIMARY KEY, status TEXT NOT NULL, reasons TEXT NOT NULL) STRICT`);
}
export const revision = db => db.prepare('SELECT revision FROM sales_revision WHERE id = 1').get().revision;
export function resetDrafts(db) {
  db.exec('DELETE FROM sales_drafts');
  db.exec('DELETE FROM windom_orders');
  db.prepare('UPDATE sales_revision SET revision = ? WHERE id = 1').run(randomUUID());
}
export function designate(customer, part, maps) {
  part = (part ?? '').trim();
  if (customer === 'Toro Company : The Toro Company - 27') {
    const entry = maps.exmark.get(part);
    const code = entry?.[2]?.trim() ?? '', label = entry?.[3]?.trimEnd() ?? '';
    return code || label ? `L${code || 'UK'} ${label}`.trimEnd() : 'LUK DECL - UNKNOWN';
  }
  if (customer === 'Toro Company : The Toro Company - 06') {
    let code = (maps.tomah.get(part)?.[1] ?? '').trim().toUpperCase();
    code = ({ BN1: 'B1', BN2: 'B2', BN3: 'B3', KTS: 'LKT', SRV: 'LSV', WHS: 'LWH' })[code] ?? code;
    if (/^B\d+$/.test(code)) return `B${Number(code.slice(1))}`;
    if (/^L\d{1,2}$/.test(code)) return `L${code.slice(1).padStart(2, '0')}`;
    return ['LKT', 'LSV', 'LWH'].includes(code) ? code : 'LUK';
  }
  if (customer === 'Toro Company : The Toro Company - 02') {
    const prefix = part.includes('-') ? part.split('-')[0].trim() : '';
    const sku = /^[+-]?\d+$/.test(prefix) ? Number(prefix) : NaN;
    const bucket = sku >= 1 && sku <= 104 ? 1 : sku >= 105 && sku <= 116 ? 2 : sku >= 117 && sku <= 121 ? 3 : sku >= 125 && sku <= 130 ? 4 : sku >= 131 && sku <= 133 ? 5 : sku >= 134 ? 6 : null;
    return bucket ? `LC${bucket}` : 'LC?';
  }
  return null;
}
export function queueData(db) {
  const drafts = new Map();
  const sources = new Map();
  for (const draft of db.prepare('SELECT * FROM sales_drafts').all()) {
    if (!drafts.has(draft.row_id)) drafts.set(draft.row_id, {});
    drafts.get(draft.row_id)[draft.field] = draft.value;
    if (!sources.has(draft.row_id)) sources.set(draft.row_id, {});
    sources.get(draft.row_id)[draft.field] = draft.source;
  }
  const reviews = new Map(db.prepare('SELECT * FROM windom_orders').all().map(r => [r.internal_id, { status: r.status, reasons: JSON.parse(r.reasons) }]));
  const rows = db.prepare('SELECT * FROM sales_orders').all().map(source => {
    const proposed = drafts.get(source.row_id) ?? {};
    const effective = { ...source, ...proposed };
    return { ...effective, original: Object.fromEntries(editableFields.map(f => [f, source[f] ?? ''])), proposed, provenance: sources.get(source.row_id) ?? {}, review: reviews.get(source.internal_id) ?? null,
      changed: editableFields.some(f => (effective[f] ?? '') !== (source[f] ?? '')),
      unknown: unknownDesignation(effective.toro_prod_line) };
  });
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.internal_id)) groups.set(row.internal_id, []);
    groups.get(row.internal_id).push(row);
  }
  const conflicts = [], exportRows = [], headerRows = [], lineRows = [], approvalRows = [];
  for (const [id, lines] of groups) {
    const values = { ship_via: [...new Set(lines.map(r => r.ship_via ?? ''))] };
    const keys = lines.map(r => r.line_id?.trim());
    const ambiguous = !id?.trim() || keys.some(k => !k) || new Set(keys).size !== keys.length;
    const review = reviews.get(id);
    const reasons = [...(ambiguous ? ['Missing or duplicate order/line identifiers.'] : []), ...(review && review.status !== 'validated' ? review.reasons : [])];
    for (const line of lines) if (line.changed && line.ship_date && !parseSalesDate(line.ship_date)) reasons.push('Invalid Ship Date.');
    const conflict = values.ship_via.length > 1 || reasons.length > 0;
    for (const line of lines) line.conflict = conflict;
    if (conflict) conflicts.push({ internal_id: id, values, reasons: [...new Set(reasons)], changed: lines.some(r => r.changed) });
    const existingMemo = lines[0].memo_main ?? '';
    let memo = appendMemo(existingMemo, importMemo);
    const crossDock = Object.values(plants).find(plant => plant.crossDock && lines.every(line => line.name === plant.customer))?.crossDock;
    if (crossDock) memo = appendMemo(memo, `DIRECT SHIP TO ROMA CROSS DOCK - ${crossDock}`);
    if (!conflict && (lines.some(r => r.changed) || crossDock && review?.status === 'validated' && memo !== existingMemo)) {
      // Primary rows also link orders whose changes are exclusively on the lines.
      headerRows.push([id, lines[0].name ?? '', values.ship_via[0], memo]);
      if (lines.every(line => line.status === 'Pending Approval')) approvalRows.push([id, 'Pending Fulfillment']);
      for (const line of lines.filter(r => r.changed)) {
        const date = line.ship_date ? formatSalesDate(parseSalesDate(line.ship_date)) : '';
        exportRows.push([id, line.line_id, line.toro_prod_line ?? '', date, values.ship_via[0]]);
        if (['toro_prod_line', 'ship_date'].some(f => (line[f] ?? '') !== line.original[f])) lineRows.push([id, line.line_id, line.item ?? '', line.toro_prod_line ?? '', date]);
      }
    }
  }
  return { rows, conflicts, exportRows, headerRows, lineRows, approvalRows };
}
export function filterRows(rows, customer = '', state = 'all') {
  return rows.filter(r => (!customer || (r.name ?? '').toLowerCase().includes(customer.toLowerCase())) &&
    (state === 'all' || state === 'changed' && r.changed || state === 'unknown' && r.unknown || state === 'conflict' && r.conflict));
}
export function saveDraft(db, row, field, value, source = 'manual') {
  const original = db.prepare(`SELECT ${field} AS value FROM sales_orders WHERE row_id = ?`).get(row);
  const manualShipDate = source === 'manual' && field === 'ship_date';
  if (value === null || (!manualShipDate && value === (original.value ?? ''))) db.prepare('DELETE FROM sales_drafts WHERE row_id = ? AND field = ?').run(row, field);
  else db.prepare('INSERT OR REPLACE INTO sales_drafts (row_id, field, value, source) VALUES (?, ?, ?, ?)').run(row, field, value, source);
}
function shipmentToken(rows) {
  const ids = rows.map(row => row.row_id).sort((a, b) => a - b);
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}
function shipmentSummaries(rows) {
  const customers = new Map();
  for (const row of rows) {
    if (!row.name) continue;
    if (!customers.has(row.name)) customers.set(row.name, new Map());
    const date = parseSalesDate(row.ship_date);
    if (!date) continue;
    const days = customers.get(row.name), day = isoDate(date);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(row);
  }
  return Object.fromEntries([...customers].map(([name, days]) => [name,
    [...days].map(([date, lines]) => ({ date, lineCount: lines.length, token: shipmentToken(lines) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  ]));
}
function toroShipmentCalendar(rows) {
  const days = new Map(), review = new Map();
  let undatedLineCount = 0;
  for (const row of rows) {
    const customer = toroShipmentCustomer(row.name);
    if (!customer) continue;
    const parsedDate = parseSalesDate(row.ship_date);
    if (!parsedDate) {
      undatedLineCount++;
      continue;
    }
    const date = isoDate(parsedDate), method = toroShipmentMethod(row.ship_via);
    if (!customer.plant || !method) {
      const label = customer.plant ?? customer.name;
      const issue = !customer.plant ? 'Plant needs mapping' : 'Ship Via needs review';
      const key = JSON.stringify([date, label, issue]);
      if (!review.has(key)) review.set(key, { date, label, issue, lineCount: 0 });
      review.get(key).lineCount++;
      // Include review-only dates when choosing the opening month.
      if (!days.has(date)) days.set(date, new Map());
      continue;
    }
    if (!days.has(date)) days.set(date, new Map());
    const groups = days.get(date), key = JSON.stringify([customer.plant, method]);
    if (!groups.has(key)) groups.set(key, { plant: customer.plant, method, lineCount: 0 });
    groups.get(key).lineCount++;
  }
  return {
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, groups]) => ({
      date, groups: [...groups.values()].sort((a, b) => a.plant.localeCompare(b.plant) || a.method.localeCompare(b.method)),
    })),
    review: [...review.values()].sort((a, b) => a.date.localeCompare(b.date) || a.label.localeCompare(b.label)),
    undatedLineCount,
  };
}
export function addWorkbenchRoutes(app, db, writeAccess, clock) {
  createWorkbench(db);
  const fresh = (req, res, next) => req.body?.revision === revision(db) ? next() : res.status(409).json({ error: 'The sales snapshot changed. Reload the queue before making updates.' });
  const json = express.json({ limit: '64kb' });
  app.post('/api/sales-orders/reset', writeAccess, json, fresh, (req, res) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      resetDrafts(db);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    res.json({ revision: revision(db) });
  });
  app.get('/api/sales-orders/queue', (req, res) => {
    const data = queueData(db);
    res.json({ revision: revision(db), rows: data.rows, conflicts: data.conflicts, exportCount: data.exportRows.length, headerExportCount: data.headerRows.length, lineExportCount: data.lineRows.length,
      customers: [...new Set(data.rows.map(r => r.name).filter(Boolean))].sort(),
      shipments: shipmentSummaries(data.rows),
      toroShipmentCalendar: toroShipmentCalendar(data.rows),
      formatVersion: db.prepare('SELECT version FROM sales_format WHERE id=1').get().version, shipVia: shipViaOptions });
  });
  app.post('/api/sales-orders/move-shipment', writeAccess, json, (req, res) => {
    const { customer, sourceDate, destinationDate, token } = req.body ?? {};
    const source = typeof sourceDate === 'string' && parseSalesDate(sourceDate);
    const destination = typeof destinationDate === 'string' && parseSalesDate(destinationDate);
    if (typeof customer !== 'string' || !customer || typeof token !== 'string' || !source || !destination || +source === +destination) {
      return res.status(400).json({ error: 'Choose a customer, a shipment day, and a different valid Ship Date.' });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare(`SELECT s.row_id, s.internal_id, s.ship_date AS original_date,
        COALESCE(d.value, s.ship_date) AS ship_date
        FROM sales_orders s LEFT JOIN sales_drafts d ON d.row_id = s.row_id AND d.field = 'ship_date'
        WHERE s.name = ?`).all(customer).filter(row => parseSalesDate(row.ship_date)?.getTime() === source.getTime());
      if (req.body.revision !== revision(db) || !rows.length || shipmentToken(rows) !== token) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'The sales snapshot or shipment lines changed. Select the shipment day again.' });
      }
      const value = formatSalesDate(destination);
      for (const row of rows) {
        const revert = parseSalesDate(row.original_date)?.getTime() === destination.getTime();
        saveDraft(db, row.row_id, 'ship_date', revert ? null : value);
      }
      for (const id of new Set(rows.map(row => row.internal_id))) invalidateWindom(db, id);
      db.exec('COMMIT');
      res.json({ moved: rows.length });
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  });
  app.post('/api/sales-orders/draft', writeAccess, json, fresh, (req, res) => {
    const { rowId, field, value } = req.body;
    if (field === 'ship_date' && value !== null && !parseSalesDate(value)) return res.status(400).json({ error: 'Enter a valid Ship Date.' });
    if (field === 'ship_via' && value !== null && !shipViaOptions.includes(value)) return res.status(400).json({ error: 'Choose a Ship Via option from the approved list.' });
    if (!editableFields.includes(field) || (value !== null && (typeof value !== 'string' || value.length > 2000)) || !db.prepare('SELECT 1 FROM sales_orders WHERE row_id = ?').get(Number(rowId))) return res.status(400).json({ error: 'Select a valid row, editable field, and text value.' });
    db.exec('BEGIN IMMEDIATE');
    try {
      saveDraft(db, Number(rowId), field, field === 'ship_date' && value !== null ? formatSalesDate(parseSalesDate(value)) : value);
      invalidateWindom(db, db.prepare('SELECT internal_id FROM sales_orders WHERE row_id=?').get(Number(rowId)).internal_id);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    res.json({ saved: true });
  });
  app.post('/api/sales-orders/auto-designate', writeAccess, json, fresh, (req, res) => {
    const { customer = '', state = 'all' } = req.body;
    if (typeof customer !== 'string' || !['all', 'changed', 'unknown', 'conflict'].includes(state)) return res.status(400).json({ error: 'Invalid queue filter.' });
    const rows = filterRows(queueData(db).rows, customer, state);
    const maps = Object.fromEntries(['exmark', 'tomah'].map(type => [type, new Map(dictionaryEntries(db, type).map(r => [r[0], r]))]));
    let updated = 0, unknown = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        if ((row.toro_prod_line ?? '').trim() || Object.hasOwn(row.proposed, 'toro_prod_line')) continue;
        const value = designate(row.name, row.upc_code, maps);
        if (value === null) continue;
        saveDraft(db, row.row_id, 'toro_prod_line', value, 'auto-designate'); updated++;
        invalidateWindom(db, row.internal_id);
        if (unknownDesignation(value)) unknown++;
      }
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    res.json({ updated, unknown });
  });
  const exportFiles = () => {
    const { headerRows, lineRows, approvalRows } = queueData(db);
    return {
      headers: csv([['Internal ID', 'Customer', 'Ship Via', 'Memo'], ...headerRows]),
      lines: csv([['Internal ID', 'Line ID', 'Item', 'Toro Prod Line #', 'Ship Date'], ...lineRows]),
      approvals: csv([['Internal ID', 'Status'], ...approvalRows]),
    };
  };
  const stamp = () => new Date().toISOString().replaceAll(':', '-');
  app.get('/api/sales-orders/export', async (req, res) => {
    const files = exportFiles();
    const zip = new JSZip();
    for (const [name, contents] of Object.entries(files)) zip.file(`sales-order-${name}.csv`, contents);
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    res.attachment(`sales-order-updates-${stamp()}.zip`).type('application/zip').send(buffer);
  });
  for (const name of ['headers', 'lines', 'approvals']) app.get(`/api/sales-orders/export/${name}`, (req, res) => res.attachment(`sales-order-${name}-${stamp()}.csv`).type('text/csv; charset=utf-8').send(exportFiles()[name]));
  addWindomRoutes(app, db, writeAccess, { revision, queueData, saveDraft, designate }, clock);
}
