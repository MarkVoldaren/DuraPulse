import { numberValue, resolveAbcItem } from './abc-analysis.js';
import { abcKey, selectedSnapshot } from './abc-store.js';
import { getSummary } from './database.js';
import { outsourcedItem } from './queue-parts.js';
import { classes, stockHealth } from '../shared/executive-stock-health.js';
import { addDays, chicagoDate, isoDate, parseSalesDate } from '../shared/sales-dates.js';

function weekStart(now) {
  const day = parseSalesDate(chicagoDate(now));
  return addDays(day, -day.getUTCDay());
}

export function backfillStockHealthScreenshots(db) {
  const save = db.prepare(`
    INSERT INTO abc_weekly_stock_health VALUES (?,?)
    ON CONFLICT(week_start) DO UPDATE SET data=excluded.data
    WHERE json_extract(abc_weekly_stock_health.data, '$.observedOn') = json_extract(excluded.data, '$.observedOn')
      AND json_type(abc_weekly_stock_health.data, '$.byClass.A.atSafety') IS NULL
  `);
  // The December 6 capture verified these scored totals for the same non-outsourced Locked ABC classes.
  const scoredTotals = [168, 318, 813];
  const captures = [
    ['2026-10-18', '2026-10-18', 30, 42, 28],
    ['2026-10-25', '2026-10-25', 36, 48, 30],
    ['2026-11-01', '2026-11-01', 35, 38, 27],
    ['2026-11-08', '2026-11-09', 40, 42, 31],
  ];
  for (const [sunday, observedOn, ...counts] of captures) {
    const byClass = Object.fromEntries(classes.map((key, index) => [
      key, { below: counts[index], atSafety: scoredTotals[index] - counts[index] },
    ]));
    save.run(sunday, JSON.stringify({ observedOn, byClass }));
  }
}

export function captureWeeklyStockHealth(db, importedAt) {
  const sunday = isoDate(weekStart(new Date(importedAt)));
  if (db.prepare('SELECT 1 FROM abc_weekly_stock_health WHERE week_start=?').get(sunday)) return;
  const { baseline, rows } = executiveStockHealth(db);
  const byClass = baseline ? stockHealth(rows).byClass : null;
  db.prepare('INSERT INTO abc_weekly_stock_health VALUES (?,?)')
    .run(sunday, JSON.stringify({ importedAt, baseline, byClass }));
}

export function seedDecemberStockHealth(db, now) {
  const sunday = '2026-12-06';
  if (isoDate(weekStart(now)) !== sunday) return;
  if (db.prepare('SELECT 1 FROM abc_weekly_stock_health WHERE week_start=?').get(sunday)) return;
  const { baseline, itemImportedAt, rows } = executiveStockHealth(db);
  if (!baseline || !itemImportedAt || new Date(itemImportedAt) > now) return;
  const byClass = stockHealth(rows).byClass;
  const capture = { importedAt: itemImportedAt, baseline, byClass, fromLoadedSnapshot: true };
  db.prepare('INSERT INTO abc_weekly_stock_health VALUES (?,?) ON CONFLICT(week_start) DO NOTHING')
    .run(sunday, JSON.stringify(capture));
}

export function recentWeeklyStockHealth(db, now) {
  const current = weekStart(now);
  const start = isoDate(addDays(current, -12 * 7));
  const end = isoDate(current);
  const records = db.prepare('SELECT week_start, data FROM abc_weekly_stock_health WHERE week_start BETWEEN ? AND ? ORDER BY week_start')
    .all(start, end);
  if (!records.length) return [];
  const byWeek = new Map(records.map(row => {
    const { importedAt, baseline, byClass, scopes, observedOn, fromLoadedSnapshot } = JSON.parse(row.data);
    return [row.week_start, { importedAt, baseline, observedOn, fromLoadedSnapshot, byClass: byClass ?? scopes?.standard ?? null }];
  }));
  const weeks = [];
  for (let day = parseSalesDate(records[0].week_start); day <= current; day = addDays(day, 7)) {
    const sunday = isoDate(day);
    weeks.push({ weekStart: sunday, capture: byWeek.get(sunday) ?? null });
  }
  return weeks;
}

export function executiveStockHealth(db) {
  const active = selectedSnapshot(db);
  const baseline = active ? { id: active.id, label: active.label } : null;
  const itemImportedAt = getSummary(db).importedAt;
  const rows = [];
  if (!baseline || !itemImportedAt) return { baseline, itemImportedAt, rows };

  const holds = new Set(db.prepare("SELECT part_key, data FROM abc_state WHERE kind='holds'").all()
    .filter(row => JSON.parse(row.data).isHeld).map(row => row.part_key));
  const itemsByUpc = new Map();
  for (const item of db.prepare('SELECT * FROM items ORDER BY item_id').iterate()) {
    const key = abcKey(item.upc_code);
    if (!key) continue;
    if (!itemsByUpc.has(key)) itemsByUpc.set(key, []);
    itemsByUpc.get(key).push(item);
  }

  const lockedRows = db.prepare('SELECT part_key, data FROM abc_snapshot_rows WHERE snapshot_id=? ORDER BY row_index');
  for (const locked of lockedRows.iterate(baseline.id)) {
    const { partNumber, abcClass, safetyStock, reorderPoint, description, isOutsourced } = JSON.parse(locked.data);
    if (!classes.includes(abcClass) || holds.has(locked.part_key)) continue;
    const { item } = resolveAbcItem(db, partNumber, itemsByUpc);
    const outsourced = item ? outsourcedItem(item) : isOutsourced;
    if (outsourced !== false) continue;
    rows.push({
      partNumber,
      abcClass,
      description: item?.description || description || null,
      safetyStock: numberValue(safetyStock),
      reorderPoint: numberValue(reorderPoint),
      onHand: numberValue(item?.on_hand),
      onOrder: item && !String(item.on_order ?? '').trim() ? 0 : numberValue(item?.on_order),
    });
  }
  return { baseline, itemImportedAt, rows };
}
