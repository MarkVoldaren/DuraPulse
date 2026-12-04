const demandColumns = `
  customer_part_number TEXT NOT NULL,
  plant_id TEXT NOT NULL,
  forecast_date TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (customer_part_number, plant_id, forecast_date)
`;

export function createDemandTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS toro_demand (${demandColumns}) STRICT, WITHOUT ROWID`);
}

export function createForecastSchema(db) {
  createDemandTable(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS toro_demand_normalized_part
      ON toro_demand (upper(trim(customer_part_number)));
    CREATE TABLE IF NOT EXISTS toro_import_status (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      importedAt TEXT NOT NULL,
      partPlantCount INTEGER NOT NULL,
      demandRowCount INTEGER NOT NULL
    ) STRICT
  `);
}

export function forecastStatus(db) {
  return db.prepare('SELECT importedAt, partPlantCount, demandRowCount FROM toro_import_status WHERE id = 1').get()
    ?? { importedAt: null, partPlantCount: 0, demandRowCount: 0 };
}

export function replaceForecast(db, stagingPath) {
  db.prepare('ATTACH DATABASE ? AS forecast_stage').run(stagingPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`
      DELETE FROM main.toro_demand;
      INSERT INTO main.toro_demand SELECT * FROM forecast_stage.toro_demand;
    `);
    const counts = db.prepare(`
      SELECT count(*) AS partPlantCount, coalesce(sum(dates), 0) AS demandRowCount
      FROM (
        SELECT count(*) AS dates FROM main.toro_demand GROUP BY customer_part_number, plant_id
      )
    `).get();
    const importedAt = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO toro_import_status VALUES (1, ?, ?, ?)')
      .run(importedAt, counts.partPlantCount, counts.demandRowCount);
    db.exec('COMMIT');
    return { importedAt, ...counts };
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.exec('DETACH DATABASE forecast_stage');
  }
}
