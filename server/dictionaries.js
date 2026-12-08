import { readFileSync } from 'node:fs';
import express from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { firstWorksheet } from './dictionary-workbook.js';
import { normalizeColors, resolveMaterials } from './dictionary-logic.js';

export const dictionaryTypes = {
  exmark: { label: 'Exmark line designation', columns: ['Part Number', 'Description', 'Code', 'Label'] },
  tomah: { label: 'Tomah line designation', columns: ['Material', 'Stock Placement'] },
  'bush-hog': { label: 'Bush Hog Min Max', columns: ['Part', 'Run Qty', 'Min', 'Preferred Stocking Level'], caseInsensitive: true },
  material: { label: 'Toro materials', columns: ['Unique Items', 'Type', 'Dictionary'], caseInsensitive: true, requireAll: true, csvOnly: true },
  color: { label: 'Colors', columns: ['raw_token', 'Mapping'], caseInsensitive: true, requireAll: true, csvOnly: true },
};
export const costRelevantTypes = ['Material', 'Overlay', 'Laminate', 'Premask', 'Selective Adhesive', 'Liner'];
export const canonical = value => String(value ?? '').trim().toLowerCase();
const entryKey = (type, value) => dictionaryTypes[type].caseInsensitive ? canonical(value) : value.trim();
export const csv = rows => rows.map(row => row.map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',')).join('\r\n') + '\r\n';
export function normalizeEntries(type, rows) {
  const size = dictionaryTypes[type].columns.length;
  const entries = new Map(); let skipped = 0, duplicates = 0;
  for (const row of rows) {
    const values = Array.from({ length: size }, (_, i) => String(row[i] ?? ''));
    values[0] = values[0].trim();
    if (!values[0]) { skipped++; continue; }
    for (let i = 1; i < size; i++) values[i] = type === 'exmark' && i === 3 ? values[i].trimEnd() : values[i].trim();
    if (dictionaryTypes[type].requireAll && values.some(v => !v)) { skipped++; continue; }
    const key = entryKey(type, values[0]);
    if (entries.has(key)) duplicates++;
    entries.set(key, values);
  }
  if (!entries.size) throw new Error('No usable dictionary entries were found.');
  return { entries: [...entries.values()], skipped, duplicates };
}
export function dictionaryEntries(db, type) {
  return db.prepare('SELECT data FROM dictionary_entries WHERE type = ? ORDER BY part').all(type).map(r => JSON.parse(r.data));
}
function bushHogInventory(db, entries) {
  const itemNames = new Map();
  const upcCodes = new Map();
  for (const { item_name, upc_code, on_hand } of db.prepare('SELECT item_name, upc_code, on_hand FROM items').all()) {
    const quantity = String(on_hand ?? '').trim() || null;
    for (const [lookup, value] of [[itemNames, item_name], [upcCodes, upc_code]]) {
      const key = canonical(value);
      if (key) lookup.set(key, lookup.has(key) ? null : quantity);
    }
  }
  const inventory = [];
  for (const [part] of entries) {
    const key = canonical(part);
    if (itemNames.has(key)) inventory.push([part, itemNames.get(key)]);
    else if (upcCodes.has(key)) inventory.push([part, upcCodes.get(key)]);
  }
  return inventory;
}
export function syncCostRates(db) {
  const unique = new Map();
  const rows = dictionaryEntries(db, 'material').filter(r => costRelevantTypes.includes(r[1]))
    .sort((a, b) => a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]));
  for (const row of rows) if (!unique.has(canonical(row[2]))) unique.set(canonical(row[2]), row[2]);
  const upsert = db.prepare(`INSERT INTO material_cost_rates (normalized_key, display_value) VALUES (?, ?)
    ON CONFLICT(normalized_key) DO UPDATE SET display_value = excluded.display_value`);
  for (const [key, value] of unique) upsert.run(key, value);
  return { rateCount: unique.size };
}
export function materialCostRates(db) {
  const active = new Set(dictionaryEntries(db, 'material').filter(r => costRelevantTypes.includes(r[1])).map(r => canonical(r[2])));
  return db.prepare('SELECT normalized_key, display_value, price_per_sq_ft FROM material_cost_rates ORDER BY display_value COLLATE NOCASE').all()
    .map(r => ({ normalizedKey: r.normalized_key, displayValue: r.display_value, pricePerSqFt: r.price_per_sq_ft, active: active.has(r.normalized_key) }));
}
export function replaceDictionary(db, type, rows) {
  const result = normalizeEntries(type, rows);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM dictionary_entries WHERE type = ?').run(type);
    const insert = db.prepare('INSERT INTO dictionary_entries VALUES (?, ?, ?)');
    for (const row of result.entries) insert.run(type, entryKey(type, row[0]), JSON.stringify(row));
    if (type === 'material') syncCostRates(db);
    db.prepare('INSERT OR REPLACE INTO dictionary_status VALUES (?, ?)').run(type, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
  return { count: result.entries.length, skipped: result.skipped, duplicates: result.duplicates };
}
export function createDictionaries(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS dictionary_entries (type TEXT NOT NULL, part TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(type, part)) STRICT;
    CREATE TABLE IF NOT EXISTS dictionary_status (type TEXT PRIMARY KEY, updatedAt TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS material_cost_rates (
      normalized_key TEXT PRIMARY KEY, display_value TEXT NOT NULL,
      price_per_sq_ft REAL CHECK(price_per_sq_ft >= 0), updated_at TEXT
    ) STRICT`);
  const seeds = { ...JSON.parse(readFileSync(new URL('./designation-seeds.json', import.meta.url), 'utf8')),
    ...JSON.parse(readFileSync(new URL('./material-color-seeds.json', import.meta.url), 'utf8')),
    'bush-hog': JSON.parse(readFileSync(new URL('./bush-hog-min-max-seed.json', import.meta.url), 'utf8')) };
  for (const type of Object.keys(dictionaryTypes)) {
    if (!db.prepare('SELECT 1 FROM dictionary_status WHERE type = ?').get(type)) replaceDictionary(db, type, seeds[type]);
  }
  syncCostRates(db);
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 } }).single('dictionary');
export function addDictionaryRoutes(app, db, writeAccess) {
  createDictionaries(db);
  app.post('/api/dictionaries/preview', writeAccess, express.json({ limit: '64kb' }), (req, res) => {
    const { colors = '', components = [] } = req.body ?? {};
    if (typeof colors !== 'string' || !Array.isArray(components) || components.length > 100 || components.some(v => typeof v !== 'string')) return res.status(400).json({ error: 'Provide color text and up to 100 component names.' });
    res.json({ colors: normalizeColors(colors, dictionaryEntries(db, 'color')),
      materials: resolveMaterials(components, dictionaryEntries(db, 'material'), materialCostRates(db)) });
  });
  app.get('/api/dictionaries/cost-rates', (req, res) => res.json({ rates: materialCostRates(db) }));
  app.get('/api/dictionaries/cost-rates/export', (req, res) => res.attachment('material-cost-rates.csv').send(csv([
    ['Display Value', 'Normalized Key', 'Price / sqft', 'Active'],
    ...materialCostRates(db).map(r => [r.displayValue, r.normalizedKey, r.pricePerSqFt, r.active ? 'Yes' : 'No']),
  ])));
  app.post('/api/dictionaries/cost-rates/sync', writeAccess, (req, res) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = syncCostRates(db); db.exec('COMMIT'); res.json(result); }
    catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
  });
  app.post('/api/dictionaries/cost-rates/entry', writeAccess, express.json({ limit: '64kb' }), (req, res) => {
    const { normalizedKey, pricePerSqFt } = req.body ?? {};
    if (typeof normalizedKey !== 'string' || typeof pricePerSqFt !== 'number' || !Number.isFinite(pricePerSqFt) || pricePerSqFt < 0) return res.status(400).json({ error: 'Enter a finite price per square foot of 0 or greater. Blank rates remain unset until a price is entered.' });
    const result = db.prepare('UPDATE material_cost_rates SET price_per_sq_ft = ?, updated_at = ? WHERE normalized_key = ?').run(pricePerSqFt, new Date().toISOString(), canonical(normalizedKey));
    if (!result.changes) return res.status(404).json({ error: 'Cost key not found. Sync keys from the material dictionary first.' });
    res.json({ saved: true });
  });
  app.get('/api/dictionaries', (req, res) => res.json(Object.entries(dictionaryTypes).map(([type, spec]) => ({ type, ...spec, count: db.prepare('SELECT count(*) AS n FROM dictionary_entries WHERE type = ?').get(type).n }))));
  app.use('/api/dictionaries/:type', (req, res, next) => dictionaryTypes[req.params.type] ? next() : res.status(404).json({ error: 'Unknown dictionary.' }));
  app.get('/api/dictionaries/:type', (req, res) => {
    const { type } = req.params;
    const entries = dictionaryEntries(db, type);
    const result = { ...dictionaryTypes[type], entries };
    if (type === 'bush-hog') {
      result.inventory = bushHogInventory(db, entries);
      result.matchedParts = result.inventory.map(([part]) => part);
    }
    res.json(result);
  });
  app.get('/api/dictionaries/:type/export', (req, res) => {
    const { type } = req.params;
    const { columns } = dictionaryTypes[type];
    const entries = dictionaryEntries(db, type);
    if (type === 'bush-hog') {
      const inventory = new Map(bushHogInventory(db, entries));
      return res.attachment('bush-hog-dictionary.csv').send(csv([
        [...columns, 'On Hand'],
        ...entries.map(row => [...row, inventory.get(row[0])]),
      ]));
    }
    res.attachment(`${type}-dictionary.csv`).send(csv([columns, ...entries]));
  });
  app.post('/api/dictionaries/:type/entry', writeAccess, express.json({ limit: '64kb' }), (req, res) => {
    if (!Array.isArray(req.body?.values) || req.body.values.some(v => typeof v !== 'string')) return res.status(400).json({ error: 'Expected text values.' });
    let row;
    try { row = normalizeEntries(req.params.type, [req.body.values]).entries[0]; } catch (e) { return res.status(400).json({ error: e.message }); }
    const { type } = req.params;
    const key = entryKey(type, row[0]);
    const original = type === 'bush-hog' && typeof req.body.originalPart === 'string' ? entryKey(type, req.body.originalPart) : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (original !== null) {
        const exists = db.prepare('SELECT 1 FROM dictionary_entries WHERE type=? AND part=?');
        if (!exists.get(type, original) || (original !== key && exists.get(type, key))) {
          db.exec('ROLLBACK');
          return res.status(409).json({ error: 'The original entry is missing or the new part already exists.' });
        }
        if (original !== key) db.prepare('DELETE FROM dictionary_entries WHERE type=? AND part=?').run(type, original);
      }
      db.prepare('INSERT OR REPLACE INTO dictionary_entries VALUES (?, ?, ?)').run(type, key, JSON.stringify(row));
      if (req.params.type === 'material') syncCostRates(db);
      db.prepare('UPDATE dictionary_status SET updatedAt = ? WHERE type = ?').run(new Date().toISOString(), req.params.type);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    res.json({ saved: true });
  });
  app.post('/api/dictionaries/:type/import', writeAccess, (req, res, next) => upload(req, res, e => e ? res.status(e.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: 'Upload one dictionary file, up to 25 MiB.' }) : next()), async (req, res) => {
    let rows;
    try {
      if (!req.file) throw new Error('Select a CSV or XLSX dictionary.');
      const type = req.params.type;
      if (/\.xlsx$/i.test(req.file.originalname)) {
        if (dictionaryTypes[type].csvOnly) throw new Error('Use the CSV format for this dictionary.');
        const source = await firstWorksheet(req.file.buffer);
        const columns = dictionaryTypes[type].columns;
        if (type === 'bush-hog') {
          if (!columns.every((column, i) => source[0]?.[i] === column)) throw new Error('The first worksheet does not match this dictionary layout.');
          rows = source.slice(1);
        } else {
          if (!source.length || (type === 'exmark' ? source[0][2] !== 'CODE' || source[0][3] !== 'Label' : source[0][0] !== 'Material' || source[0][4] !== 'Stock placement')) throw new Error('The first worksheet does not match this dictionary layout.');
          rows = source.slice(1).map(r => type === 'exmark' ? [r[0], r[1], r[2], r[3]] : [r[0], r[4]]);
        }
      } else if (/\.csv$/i.test(req.file.originalname)) {
        const source = parse(new TextDecoder('utf-8', { fatal: true }).decode(req.file.buffer), { bom: true, skip_empty_lines: true });
        const indexes = dictionaryTypes[type].columns.map(h => source[0]?.indexOf(h));
        if (indexes.some(i => i === undefined || i < 0) || new Set(source[0]).size !== source[0].length) throw new Error('CSV headers do not match the dictionary download format.');
        rows = source.slice(1).map(r => indexes.map(i => r[i]));
      } else throw new Error('Select a CSV or XLSX file.');
      normalizeEntries(type, rows);
    } catch (e) { return res.status(400).json({ error: e.message }); }
    res.json(replaceDictionary(db, req.params.type, rows));
  });
}
