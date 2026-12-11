import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import multer from 'multer';
import { ImportError } from './import.js';

export const historyHeaders = ['part_number', 'invoice_date', 'plant_name', 'quantity_total', 'source_row_count', 'distinct_customer_number_count'];
export const recentHeaders = ['Customer', 'UPC', 'Item', 'SO/TO Number', 'Actual Ship Date', 'Printed/OS', 'Amount', 'Quantity', 'Document Number'];
const plants = [
  ['639243', 'The Charles Machine Works, Inc.', 'Charles Machine Works'],
  ['639245', 'The Toro Company', 'Toro'], ['639246', 'The Toro Company - 02', 'Windom'],
  ['639247', 'The Toro Company - 05', 'Plymouth'], ['639248', 'The Toro Company - 06', 'Tomah'],
  ['639249', 'The Toro Company - 08', 'Riverside'], ['639250', 'The Toro Company - 24', 'El cajon'],
  ['639251', 'The Toro Company - 25', 'El Paso'], ['639252', 'The Toro Company - 26', 'Sanford'],
  ['639253', 'The Toro Company - 27', 'Exmark'], ['639254', 'The Toro Company - 31', 'Boss'],
  ['639255', 'The Toro Company - 34 (Intimidator)', 'Intimidator'], ['639256', 'The Toro Company - 47', 'Toro'],
  ['639257', 'Toro Princ. Mfg. Singapore Pte.Ltd 1030', 'Juarez Plant 2'],
  ['639258', 'Toro Princ. Mfg. Singapore Pte.Ltd. 1029', 'Juarez Plant 1'],
  ['639259', 'Toro Princ. Mfg. Singapore Pte.Ltd. 1035', 'Juarez Plant 3'],
  ['639260', 'Toro Princ. Mfg.(Singapore)Pte.Ltd. 1033', 'Monterrey'],
  ['639244', 'Toro U.K. Limited', 'Toro UK'], ['661532', 'The Toro Company - 11', 'Toro'],
];
const aliases = new Map(plants.flatMap(([id, name, plant]) => [[id, plant], [name.toLowerCase(), plant], [plant.toLowerCase(), plant]]));
for (let n = 1; n <= 3; n++) aliases.set(`jplant${n}`, `Juarez Plant ${n}`);
aliases.set('toro company', 'Toro');
export function normalizeHistoryPlant(value) {
  const text = value.trim();
  const candidate = text.includes(':') ? text.split(':').at(-1).trim() : text;
  return aliases.get(text.toLowerCase()) ?? aliases.get(candidate.toLowerCase()) ?? candidate;
}
export function historyDate(value) {
  let year, month, day;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) [year, month, day] = value.split('-').map(Number);
  else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value)) [month, day, year] = value.split('/').map(Number);
  else return null;
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(0, 0, 0, 0);
  return year >= 1 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
}
function numeric(value, fail, label, count = false) {
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) fail(`Invalid ${label}.`);
  const result = Number(value.replaceAll(',', ''));
  if (!Number.isFinite(result) || count && (!Number.isSafeInteger(result) || result < 0)) fail(`Invalid ${label}.`);
  return result;
}
export function parseHistoryFile(file, recent = false) {
  const fail = (message, record) => { throw new ImportError(message, file.originalname, record); };
  let content;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer); } catch { fail('Expected a UTF-8 CSV file.'); }
  let records;
  try { records = parse(content, { bom: true, skip_empty_lines: true, trim: true }); }
  catch (e) { fail(`Malformed CSV (line ${e.lines ?? '?'}).`, (e.records ?? 0) + 1); }
  const headers = records.shift() ?? [];
  const required = recent ? recentHeaders : historyHeaders;
  if (new Set(headers).size !== headers.length) fail('Column headers must be unique.', 1);
  const missing = required.filter(h => !headers.includes(h));
  if (missing.length) fail(`Missing columns: ${missing.join(', ')}.`, 1);
  const daily = new Map(), details = []; let skippedFooterCount = 0;
  records.forEach((values, index) => {
    const row = Object.fromEntries(headers.map((h, i) => [h, values[i]]));
    const invalid = message => fail(message, index + 2);
    if (recent && row.Customer.toLowerCase() === 'overall total' && ['UPC', 'Item', 'SO/TO Number', 'Actual Ship Date', 'Printed/OS', 'Document Number'].every(h => !row[h])) { skippedFooterCount++; return; }
    const partNumber = row[recent ? 'UPC' : 'part_number'];
    const plantName = normalizeHistoryPlant(row[recent ? 'Customer' : 'plant_name']);
    const shipDate = historyDate(row[recent ? 'Actual Ship Date' : 'invoice_date']);
    if (!partNumber || !plantName) invalid('Part number and plant/customer are required.');
    if (!shipDate) invalid('Invalid shipment date; use M/D/YYYY or YYYY-MM-DD.');
    const quantityTotal = numeric(row[recent ? 'Quantity' : 'quantity_total'], invalid, 'quantity');
    const key = JSON.stringify([partNumber, shipDate, plantName]);
    if (recent) {
      const amount = row.Amount ? numeric(row.Amount, invalid, 'amount') : null;
      details.push({ ...row, normalizedPlant: plantName, shipDate, quantity: quantityTotal, amount });
      const group = daily.get(key) ?? { partNumber, shipDate, plantName, quantityTotal: 0, sourceRowCount: 0, customers: new Set() };
      group.quantityTotal += quantityTotal; group.sourceRowCount++; group.customers.add(row.Customer);
      if (!Number.isFinite(group.quantityTotal)) invalid('Aggregated quantity is not finite.');
      daily.set(key, group);
    } else {
      if (daily.has(key)) invalid('Duplicate normalized part/date/plant key.');
      const sourceRowCount = numeric(row.source_row_count, invalid, 'source row count', true);
      const distinctCustomerCount = numeric(row.distinct_customer_number_count, invalid, 'customer count', true);
      if (!sourceRowCount || distinctCustomerCount > sourceRowCount) invalid('Inconsistent source/customer counts.');
      daily.set(key, { partNumber, shipDate, plantName, quantityTotal, sourceRowCount, distinctCustomerCount });
    }
  });
  if (!daily.size) fail('The CSV must contain at least one shipment record.');
  return { rows: [...daily.values()].map(({ customers, ...r }) => ({ ...r, distinctCustomerCount: customers ? customers.size : r.distinctCustomerCount })), details, processedRows: records.length - skippedFooterCount, skippedFooterCount };
}
export function initializeHistory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS toro_ship_history (
    part_number TEXT NOT NULL, ship_date TEXT NOT NULL, plant_name TEXT NOT NULL,
    quantity_total REAL NOT NULL, source_row_count INTEGER NOT NULL, distinct_customer_count INTEGER NOT NULL,
    PRIMARY KEY (part_number, ship_date, plant_name)) STRICT;
    CREATE INDEX IF NOT EXISTS toro_ship_history_date ON toro_ship_history(ship_date, plant_name);
    CREATE INDEX IF NOT EXISTS toro_ship_history_plant ON toro_ship_history(plant_name, ship_date);
    CREATE TABLE IF NOT EXISTS toro_ship_history_recent (row_id INTEGER PRIMARY KEY, detail TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS toro_ship_history_imports (kind TEXT PRIMARY KEY, metadata TEXT NOT NULL) STRICT;`);
}
export function historyStatus(db) {
  const totals = db.prepare('SELECT count(*) AS rowCount, min(ship_date) AS start, max(ship_date) AS end FROM toro_ship_history').get();
  const imports = Object.fromEntries(db.prepare('SELECT * FROM toro_ship_history_imports').all().map(r => [r.kind, JSON.parse(r.metadata)]));
  return { ...totals, baseline: imports.baseline ?? null, recent: imports.recent ?? null };
}
export function importHistory(db, batch, filename, recent = false) {
  db.exec('BEGIN IMMEDIATE');
  try {
    let updatedKeys = 0;
    const exists = db.prepare('SELECT 1 FROM toro_ship_history WHERE part_number=? AND ship_date=? AND plant_name=?');
    if (recent) for (const r of batch.rows) updatedKeys += Boolean(exists.get(r.partNumber, r.shipDate, r.plantName));
    else { db.exec('DELETE FROM toro_ship_history; DELETE FROM toro_ship_history_recent'); db.prepare("DELETE FROM toro_ship_history_imports WHERE kind='recent'").run(); }
    const insert = db.prepare(`INSERT INTO toro_ship_history VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(part_number, ship_date, plant_name) DO UPDATE SET quantity_total=excluded.quantity_total, source_row_count=excluded.source_row_count, distinct_customer_count=excluded.distinct_customer_count`);
    for (const r of batch.rows) insert.run(r.partNumber, r.shipDate, r.plantName, r.quantityTotal, r.sourceRowCount, r.distinctCustomerCount);
    if (recent) {
      db.exec('DELETE FROM toro_ship_history_recent');
      const detail = db.prepare('INSERT INTO toro_ship_history_recent(detail) VALUES (?)');
      for (const r of batch.details) detail.run(JSON.stringify(r));
    }
    const metadata = { filename, importedAt: new Date().toISOString(), processedRows: batch.processedRows, insertedKeys: batch.rows.length - updatedKeys, updatedKeys, skippedFooterCount: batch.skippedFooterCount };
    db.prepare('INSERT OR REPLACE INTO toro_ship_history_imports VALUES (?, ?)').run(recent ? 'recent' : 'baseline', JSON.stringify(metadata));
    db.exec('COMMIT'); return historyStatus(db);
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}
function historyDateFilter(query) {
  const clauses = [], args = [];
  for (const [name, op] of [['start', '>='], ['end', '<=']]) if (query[name]) {
    if (typeof query[name] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(query[name]) || !historyDate(query[name])) throw new ImportError(`Invalid ${name} date.`);
    clauses.push(`ship_date ${op} ?`); args.push(query[name]);
  }
  if (query.start && query.end && query.start > query.end) throw new ImportError('Start date must not follow end date.');
  return { clauses, args };
}
export function historyRows(db, query) {
  const { clauses, args } = historyDateFilter(query);
  for (const name of ['search', 'plant']) if (query[name] !== undefined && typeof query[name] !== 'string') throw new ImportError(`Invalid ${name} filter.`);
  if (query.search?.trim()) { clauses.push('instr(lower(part_number), lower(?)) > 0'); args.push(query.search.trim()); }
  if (query.plant) { clauses.push('plant_name = ?'); args.push(query.plant); }
  const requested = query.page ?? '1';
  if (!['string', 'number'].includes(typeof requested) || !/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(Number(requested))) throw new ImportError('Invalid page.');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const totals = db.prepare(`SELECT count(*) AS rowCount, coalesce(sum(quantity_total),0) AS quantityTotal, min(ship_date) AS start, max(ship_date) AS end FROM toro_ship_history ${where}`).get(...args);
  const pageCount = Math.max(1, Math.ceil(totals.rowCount / 50)), page = Math.min(Number(requested), pageCount);
  const rows = db.prepare(`SELECT part_number AS partNumber, ship_date AS shipDate, plant_name AS plantName, quantity_total AS quantityTotal, source_row_count AS sourceRowCount, distinct_customer_count AS distinctCustomerCount FROM toro_ship_history ${where} ORDER BY ship_date DESC, part_number, plant_name LIMIT 50 OFFSET ?`).all(...args, (page - 1) * 50);
  return { rows, totals, page, pageCount, pageSize: 50, plants: db.prepare('SELECT DISTINCT plant_name FROM toro_ship_history ORDER BY plant_name').all().map(r => r.plant_name) };
}
export function exportHistory(db) {
  const escape = v => /[",\r\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v);
  const lines = [historyHeaders.join(',')];
  for (const r of db.prepare('SELECT * FROM toro_ship_history ORDER BY ship_date, part_number, plant_name').iterate()) {
    const [y, m, d] = r.ship_date.split('-');
    lines.push([r.part_number, `${m}/${d}/${y}`, r.plant_name, r.quantity_total, r.source_row_count, r.distinct_customer_count].map(escape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
async function exportPartsByPlant(db, query) {
  if (!query.start || !query.end) throw new ImportError('Choose both dates for the parts export.');
  const { args } = historyDateFilter(query);
  const parts = db.prepare(`SELECT DISTINCT plant_name, part_number FROM toro_ship_history
    WHERE ship_date BETWEEN ? AND ? ORDER BY plant_name, part_number`).all(...args);
  if (!parts.length) throw new ImportError('No shipments match the selected date range.');

  const normalize = value => value?.trim().toUpperCase();
  const byUpc = new Map(), byName = new Map();
  for (const item of db.prepare('SELECT upc_code, item_name, description FROM items').iterate()) {
    for (const [index, value] of [[byUpc, item.upc_code], [byName, item.item_name]]) {
      const key = normalize(value);
      if (key) {
        const description = item.description?.trim() || '';
        index.set(key, index.has(key) && index.get(key) !== description ? '' : description);
      }
    }
  }

  const workbook = new ExcelJS.Workbook(), sheets = new Map(), usedNames = new Set(['history']);
  for (const { plant_name: plant, part_number: part } of parts) {
    if (!sheets.has(plant)) {
      const base = plant.replace(/[\\/*?:\[\]\x00-\x1f]/g, '_').replace(/^'+|'+$/g, '') || 'Plant';
      let name = base.slice(0, 31).replace(/'+$/, ''), count = 2;
      while (usedNames.has(name.toLowerCase())) {
        const suffix = ` (${count++})`;
        name = base.slice(0, 31 - suffix.length) + suffix;
      }
      usedNames.add(name.toLowerCase());
      const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
      sheet.columns = [{ header: 'Part number', width: 24 }, { header: 'Description', width: 65 }];
      sheet.getRow(1).font = { bold: true };
      sheets.set(plant, sheet);
    }
    const key = normalize(part);
    sheets.get(plant).addRow([part, byUpc.get(key) ?? byName.get(key) ?? '']);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
export function addHistoryRoutes(app, db, uploadAccess) {
  initializeHistory(db);
  const base = '/api/toro-ship-history';
  app.get(base, (req, res) => res.json(historyStatus(db)));
  app.get(`${base}/rows`, (req, res) => res.json(historyRows(db, req.query)));
  app.get(`${base}/export`, (req, res) => res.type('text/csv').attachment('toro-ship-history.csv').send(exportHistory(db)));
  app.get(`${base}/parts-by-plant`, async (req, res) => {
    const workbook = await exportPartsByPlant(db, req.query);
    res.attachment(`toro-parts-by-plant-${req.query.start}-to-${req.query.end}.xlsx`).send(workbook);
  });
  for (const recent of [false, true]) {
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 } }).single(recent ? 'recentShipments' : 'shipHistory');
    app.post(`${base}/${recent ? 'recent/' : ''}import`, uploadAccess, (req, res, next) => {
      if (!req.is('multipart/form-data')) return res.status(400).json({ error: 'Upload one CSV as multipart form data.' });
      upload(req, res, error => {
        if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Maximum file size is 25 MiB.' : 'Send one file in the correct CSV input.' });
        next();
      });
    }, (req, res) => {
      if (!req.file) throw new ImportError('Select a Toro shipment CSV.');
      res.json(importHistory(db, parseHistoryFile(req.file, recent), req.file.originalname, recent));
    });
  }
}
