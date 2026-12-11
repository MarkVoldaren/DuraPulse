import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { datasets } from './import.js';
import { createPlantShippingRules } from './plant-shipping.js';

const schemas = Object.entries(datasets);
const idColumns = dataset => dataset.requiredIds ?? dataset.key;

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  for (const [, dataset] of schemas) {
    const columns = Object.keys(dataset.columns).map(column =>
      idColumns(dataset).includes(column) ? `${column} TEXT NOT NULL` : `${column} TEXT`);
    if (dataset.key.length) {
      columns.push(`PRIMARY KEY (${dataset.key.join(', ')})`);
    } else {
      columns.unshift('row_id INTEGER PRIMARY KEY');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS ${dataset.table} (${columns.join(', ')}) STRICT`);
    if (dataset.table === 'items' && !db.prepare('PRAGMA table_info(items)').all().some(column => column.name === 'description')) {
      db.exec('ALTER TABLE items ADD COLUMN description TEXT');
    }
  }
  for (const column of ['art_memo', 'customer_revision_id']) {
    if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === column)) db.exec(`ALTER TABLE items ADD COLUMN ${column} TEXT`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS items_name ON items (item_name);
    CREATE INDEX IF NOT EXISTS items_upc ON items (upc_code);
    CREATE INDEX IF NOT EXISTS connectors_bom ON bom_connectors (bom_id);
    CREATE INDEX IF NOT EXISTS components_bom ON bom_components (bom_id);
    CREATE INDEX IF NOT EXISTS components_item ON bom_components (component_id);
    CREATE TABLE IF NOT EXISTS import_summary (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      summary TEXT NOT NULL
    ) STRICT;
  `);
  createPlantShippingRules(db);
  return db;
}

export function getSummary(db) {
  const row = db.prepare('SELECT summary FROM import_summary WHERE id = 1').get();
  return row ? JSON.parse(row.summary) : {
    importedAt: null,
    counts: { itemMaster: 0, bomConnectors: 0, bomComponents: 0 },
    warnings: {
      connectorsWithoutItem: 0,
      componentsWithoutItem: 0,
      connectorsWithoutComponents: 0,
      componentsWithoutConnector: 0,
    },
  };
}

export function replaceDatabase(db, batch, { clock = () => new Date(), onReplace } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [field, { table, columns }] of schemas) {
      const names = Object.keys(columns);
      const placeholders = names.map(() => '?').join(', ');
      db.exec(`DELETE FROM ${table}`);
      const insert = db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${placeholders})`);
      for (const row of batch[field]) insert.run(...row);
    }

    const warnings = db.prepare(`
      SELECT
        (SELECT count(*) FROM bom_connectors c WHERE NOT EXISTS
          (SELECT 1 FROM items i WHERE i.item_id = c.item_id)) AS connectorsWithoutItem,
        (SELECT count(*) FROM bom_components c WHERE NOT EXISTS
          (SELECT 1 FROM items i WHERE i.item_id = c.component_id)) AS componentsWithoutItem,
        (SELECT count(*) FROM bom_connectors c WHERE NOT EXISTS
          (SELECT 1 FROM bom_components p WHERE p.bom_id = c.bom_id)) AS connectorsWithoutComponents,
        (SELECT count(*) FROM bom_components p WHERE NOT EXISTS
          (SELECT 1 FROM bom_connectors c WHERE c.bom_id = p.bom_id)) AS componentsWithoutConnector
    `).get();
    const summary = {
      importedAt: clock().toISOString(),
      counts: Object.fromEntries(schemas.map(([field]) => [field, batch[field].length])),
      warnings: { ...warnings },
    };
    db.prepare('INSERT OR REPLACE INTO import_summary (id, summary) VALUES (1, ?)').run(JSON.stringify(summary));
    onReplace?.(db, summary.importedAt);
    db.exec('COMMIT');
    return summary;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
