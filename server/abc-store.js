import { createHash } from 'node:crypto';
import { transaction, id, now } from './queue-database.js';

export const abcKey = value => String(value ?? '').trim().toUpperCase();
export const abcFail = (message, status = 400) => { const error = new Error(message); error.status = status; throw error; };
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export function createAbcSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS abc_snapshots (id TEXT PRIMARY KEY, label TEXT NOT NULL, cost_basis TEXT NOT NULL, created_at TEXT NOT NULL, metadata TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS abc_snapshot_rows (id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES abc_snapshots(id), row_index INTEGER NOT NULL, part_key TEXT NOT NULL, data TEXT NOT NULL, original TEXT NOT NULL, UNIQUE(snapshot_id,row_index)) STRICT;
    CREATE INDEX IF NOT EXISTS abc_snapshot_part ON abc_snapshot_rows(snapshot_id,part_key);
    CREATE TABLE IF NOT EXISTS abc_state (kind TEXT NOT NULL, part_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,part_key)) STRICT;
    CREATE TABLE IF NOT EXISTS abc_notes (id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, part_key TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(snapshot_id,part_key)) STRICT;
    CREATE TABLE IF NOT EXISTS abc_kpis (id TEXT PRIMARY KEY, date_key TEXT NOT NULL, scope TEXT NOT NULL, basis TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(date_key,scope,basis)) STRICT;
    CREATE TABLE IF NOT EXISTS abc_weekly_stock_health (week_start TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS abc_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS abc_selections (part_key TEXT PRIMARY KEY, item_id TEXT NOT NULL, bom_id TEXT, revision_id TEXT, source_signature TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS abc_migration_records (source TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY(source,kind,source_id)) STRICT;
    CREATE TABLE IF NOT EXISTS abc_planning (row_id INTEGER PRIMARY KEY, part_key TEXT, data TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS abc_planning_part ON abc_planning(part_key);
    CREATE TABLE IF NOT EXISTS abc_planning_status (id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL) STRICT;`);
  db.exec('CREATE INDEX IF NOT EXISTS items_abc_upc ON items(upper(trim(upc_code)))');
}
export function snapshotList(db) { return db.prepare('SELECT s.*, (SELECT count(*) FROM abc_snapshot_rows r WHERE r.snapshot_id=s.id) row_count FROM abc_snapshots s ORDER BY created_at DESC,id').all().map(s => { const {rows,...metadata}=JSON.parse(s.metadata);return {id:s.id,label:s.label,costBasis:s.cost_basis,createdAt:s.created_at,rowCount:s.row_count,metadata}; }); }
export function selectedSnapshot(db, requested) {
  const selected = requested || db.prepare("SELECT value FROM abc_settings WHERE key='activeSnapshot'").get()?.value;
  return selected ? db.prepare('SELECT * FROM abc_snapshots WHERE id=?').get(selected) : db.prepare('SELECT * FROM abc_snapshots ORDER BY created_at DESC,id LIMIT 1').get();
}
export function insertSnapshot(db, snapshot, rows, originals = rows) {
  const {rows:sourceRows,...metadata}=snapshot;
  db.prepare('INSERT INTO abc_snapshots VALUES(?,?,?,?,?)').run(snapshot.id,snapshot.label,snapshot.costBasis,snapshot.createdAt,JSON.stringify(metadata));
  const insert = db.prepare('INSERT INTO abc_snapshot_rows VALUES(?,?,?,?,?,?)');
  rows.forEach((row,index) => insert.run(originals[index].id ?? id(),snapshot.id,originals[index].rowIndex ?? index,abcKey(row.partNumber),JSON.stringify(row),JSON.stringify(originals[index])));
}
export const packageChecksum = value => digest({ format:value.format,version:value.version,source:value.source,exportedAt:value.exportedAt,counts:value.counts,data:value.data });
const collections = ['snapshots','holds','retirements','notes','kpis'];
export function migrationRecords(pkg) {
  if (!pkg || pkg.format !== 'durapulse-jitformat-abc' || pkg.version !== 1 || typeof pkg.source !== 'string' || !pkg.source || !pkg.exportedAt || !pkg.data || pkg.checksum !== packageChecksum(pkg)) abcFail('Unsupported or damaged ABC transfer package.');
  const records = [], ids = new Map();
  for (const kind of collections) {
    const rows = pkg.data[kind]; if (!Array.isArray(rows) || pkg.counts?.[kind] !== rows.length) abcFail(`Invalid ${kind} manifest.`);
    ids.set(kind,new Set());
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id || ids.get(kind).has(row.id)) abcFail(`Invalid/duplicate ${kind} identity.`);
      ids.get(kind).add(row.id); records.push({ kind,row,checksum:digest(row) });
      if (kind === 'snapshots') {
        if (!row.label || !['averageCost','stackCost'].includes(row.costBasis) || !Number.isFinite(Date.parse(row.createdAt)) || !Array.isArray(row.rows)) abcFail('Invalid snapshot metadata.');
        const indexes = new Set(), rowIds = ids.get('snapshotRows') ?? new Set(); ids.set('snapshotRows',rowIds);
        for (const r of row.rows) {
          if (!r.id || rowIds.has(r.id) || r.snapshotId !== row.id || !Number.isInteger(r.rowIndex) || indexes.has(r.rowIndex) || !r.rowData || !r.partNumber || !['A','B','C','C0'].includes(r.abcClass) || ![r.reorderPoint,r.safetyStock].every(Number.isFinite)) abcFail('Invalid snapshot row.');
          if (r.rowData.partNumber !== r.partNumber || r.rowData.abcClass !== r.abcClass || r.rowData.reorderPoint !== r.reorderPoint || r.rowData.safetyStock !== r.safetyStock) abcFail('Snapshot columns disagree with original row payload.');
          rowIds.add(r.id); indexes.add(r.rowIndex);
        }
      } else if (kind === 'holds' || kind === 'retirements') {
        if (!row.partNumber || typeof row[kind === 'holds' ? 'isHeld' : 'isRetired'] !== 'boolean') abcFail(`Invalid ${kind} state.`);
      } else if (kind === 'notes') { if (!row.partNumber || typeof row.note !== 'string') abcFail('Invalid priority note.'); }
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(row.dateKey) || !['standard','outsourced'].includes(row.scope) || !['aBelowSafety','aWithoutWip','bBelowSafety','bWithoutWip','cBelowSafety','cWithoutWip'].every(k => Number.isInteger(row[k]) && row[k] >= 0)) abcFail('Invalid KPI observation.');
    }
  }
  if (pkg.counts.rows !== (ids.get('snapshotRows')?.size ?? 0)) abcFail('Snapshot row manifest mismatch.');
  for (const note of pkg.data.notes) if (!ids.get('snapshots').has(note.snapshotId)) abcFail('Note references a missing snapshot.');
  return records;
}
export function migrationPreview(db,pkg) {
  const records = migrationRecords(pkg), conflicts = []; let existing = 0;
  for (const r of records) {
    const prior = db.prepare('SELECT checksum FROM abc_migration_records WHERE source=? AND kind=? AND source_id=?').get(pkg.source,r.kind,r.row.id);
    if (prior) { if (prior.checksum !== r.checksum) conflicts.push(`${r.kind}: ${r.row.id}`); else existing++; }
    else {
      const table = { snapshots:'abc_snapshots',notes:'abc_notes',kpis:'abc_kpis' }[r.kind];
      const local = table ? db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(r.row.id) : db.prepare('SELECT 1 FROM abc_state WHERE kind=? AND part_key=?').get(r.kind,abcKey(r.row.partNumber));
      if (local) conflicts.push(`${r.kind}: ${r.row.id} already exists outside this transfer`);
      if (r.kind === 'snapshots' && r.row.rows.some(row => db.prepare('SELECT 1 FROM abc_snapshot_rows WHERE id=?').get(row.id))) conflicts.push(`Snapshot row identity collision: ${r.row.id}`);
    }
  }
  return { counts:pkg.counts,existingRecords:existing,newRecords:records.length-existing,conflicts,checksum:pkg.checksum };
}
export function importMigration(db,pkg) {
  return transaction(db,() => {
    const preview = migrationPreview(db,pkg); if (preview.conflicts.length) abcFail('Transfer conflicts: '+preview.conflicts.slice(0,5).join('; '),409);
    for (const {kind,row,checksum} of migrationRecords(pkg)) {
      if (db.prepare('SELECT 1 FROM abc_migration_records WHERE source=? AND kind=? AND source_id=?').get(pkg.source,kind,row.id)) continue;
      if (kind === 'snapshots') { const ordered = [...row.rows].sort((a,b)=>a.rowIndex-b.rowIndex); insertSnapshot(db,row,ordered.map(r=>r.rowData),ordered); }
      else if (['holds','retirements'].includes(kind)) db.prepare('INSERT INTO abc_state VALUES(?,?,?)').run(kind,abcKey(row.partNumber),JSON.stringify(row));
      else if (kind === 'notes') db.prepare('INSERT INTO abc_notes VALUES(?,?,?,?)').run(row.id,row.snapshotId,abcKey(row.partNumber),JSON.stringify(row));
      else db.prepare('INSERT INTO abc_kpis VALUES(?,?,?,?,?)').run(row.id,row.dateKey,row.scope,row.calculationBasis ?? 'netAvailable',JSON.stringify(row));
      db.prepare('INSERT INTO abc_migration_records VALUES(?,?,?,?)').run(pkg.source,kind,row.id,checksum);
    }
    const newest = snapshotList(db)[0];
    if (newest) db.prepare("INSERT OR IGNORE INTO abc_settings VALUES('activeSnapshot',?)").run(newest.id);
    db.prepare("INSERT OR IGNORE INTO abc_settings VALUES('migrationVerified',?)").run('false');
    const expected=pkg.data.snapshots.flatMap(s=>s.rows);
    if(!expected.every(r=>{const stored=db.prepare('SELECT original,data FROM abc_snapshot_rows WHERE id=?').get(r.id);return stored&&digest(JSON.parse(stored.original))===digest(r)&&digest(JSON.parse(stored.data))===digest(r.rowData);}))abcFail('Migration reconciliation failed.',500);
    const report={...pkg.counts,checksum:pkg.checksum,source:pkg.source,reconciled:true,verifiedAt:now()};
    db.prepare("INSERT OR REPLACE INTO abc_settings VALUES('migrationReport',?)").run(JSON.stringify(report));
    return { ...preview,report,snapshots:snapshotList(db).map(({metadata,...s})=>s) };
  });
}
export function setPartState(db,kind,partNumber,enabled,reason) {
  const field = kind === 'holds' ? 'isHeld' : 'isRetired';
  const prior = db.prepare('SELECT data FROM abc_state WHERE kind=? AND part_key=?').get(kind,abcKey(partNumber));
  const value = { ...(prior ? JSON.parse(prior.data) : {id:id(),partNumber,createdAt:now()}),[field]:enabled,reason,updatedAt:now() };
  value[kind==='holds'?(enabled?'heldAt':'releasedAt'):(enabled?'retiredAt':'restoredAt')]=now();
  db.prepare('INSERT OR REPLACE INTO abc_state VALUES(?,?,?)').run(kind,abcKey(partNumber),JSON.stringify(value)); return value;
}
