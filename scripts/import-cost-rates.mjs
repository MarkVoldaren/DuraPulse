import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Read the JITFormat MaterialCostRate JSON export from stdin. Preview by default.
const apply = process.argv.includes('--apply');
const path = process.env.DATABASE_PATH ?? 'data/durapulse.sqlite';
if (!existsSync(path)) throw new Error(`Existing DuraPulse database not found: ${path}`);
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const source = JSON.parse(input.replace(/^\uFEFF/, ''));
if (!Array.isArray(source) || !source.length) throw new Error('Expected a nonempty array of JITFormat cost rates.');
const saved = new Map();
for (const row of source) {
  if (row.pricePerSqFt === null) continue;
  const key = String(row.normalizedKey ?? '').trim().toLowerCase();
  const display = String(row.displayValue ?? '').trim();
  if (!key || !display || typeof row.pricePerSqFt !== 'number' || !Number.isFinite(row.pricePerSqFt) || row.pricePerSqFt < 0) throw new Error('Source contains an invalid saved cost rate. Nothing imported.');
  if (saved.has(key)) throw new Error(`Source contains a duplicate normalized key: ${key}`);
  saved.set(key, { ...row, normalizedKey: key, displayValue: display });
}
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout = 5000;');
try {
  db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
  const previous = db.prepare('SELECT * FROM material_cost_rates ORDER BY normalized_key').all();
  const byKey = new Map(previous.map(row => [row.normalized_key, row]));
  const summary = { sourceKeys: source.length, savedSourcePrices: saved.size, unsetSourcePrices: source.length - saved.size,
    updated: 0, added: 0, unchanged: 0, addedKeys: [], applied: apply };
  for (const [key, row] of saved) {
    const existing = byKey.get(key);
    if (!existing) { summary.added++; summary.addedKeys.push(key); }
    else if (existing.price_per_sq_ft === row.pricePerSqFt) summary.unchanged++;
    else summary.updated++;
  }
  if (apply) {
    const directory = join(dirname(path), 'backups');
    mkdirSync(directory, { recursive: true });
    const backup = join(directory, `material-cost-rates-${Date.now()}.json`);
    writeFileSync(backup, JSON.stringify({ backedUpAt: new Date().toISOString(), rates: previous }, null, 2), { flag: 'wx' });
    const upsert = db.prepare(`INSERT INTO material_cost_rates (normalized_key, display_value, price_per_sq_ft, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(normalized_key) DO UPDATE SET
      price_per_sq_ft = excluded.price_per_sq_ft, updated_at = excluded.updated_at`);
    const now = new Date().toISOString();
    for (const row of saved.values()) upsert.run(row.normalizedKey, row.displayValue, row.pricePerSqFt, now);
    for (const row of saved.values()) {
      if (db.prepare('SELECT price_per_sq_ft FROM material_cost_rates WHERE normalized_key = ?').get(row.normalizedKey)?.price_per_sq_ft !== row.pricePerSqFt) throw new Error('Imported rate verification failed.');
    }
    summary.backup = backup;
  }
  db.exec('COMMIT');
  console.log(JSON.stringify(summary));
} finally {
  if (db.isTransaction) db.exec('ROLLBACK');
  db.close();
}
