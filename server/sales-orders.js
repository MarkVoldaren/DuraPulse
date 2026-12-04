import multer from 'multer';
import { ImportError, readCsv } from './import.js';
import { addWorkbenchRoutes, resetDrafts } from './sales-workbench.js';

export const salesOrders = {
  label: 'Sales orders',
  key: [],
  columns: {
    ship_date: 'Ship Date',
    document_number: 'Document Number',
    internal_id: 'Internal ID',
    line_id: 'Line ID',
    name: 'Name',
    item: 'Item',
    quantity: 'Quantity',
    quantity_fulfilled_received: 'Quantity Fulfilled/Received',
    location: 'Location',
    upc_code: 'UPC Code',
    shipping_address: 'Shipping Address',
    ship_via: 'Ship Via',
    status: 'Status',
    associated_print_work_order: 'Associated Print/Work Order',
    toro_prod_line: 'Toro Prod Line #',
    delivery_requested: 'Delivery Requested',
    memo_main: 'Memo (Main)',
  },
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 },
}).single('salesOrders');

export function salesOrdersStatus(db) {
  return db.prepare('SELECT importedAt, rowCount FROM sales_orders_status WHERE id = 1').get()
    ?? { importedAt: null, rowCount: 0 };
}

export function addSalesOrdersRoutes(app, db, localOnly, clock, salesImportAccess = localOnly) {
  const columns = Object.keys(salesOrders.columns);
  db.exec(`CREATE TABLE IF NOT EXISTS sales_orders (
    row_id INTEGER PRIMARY KEY, ${columns.map(column => `${column} TEXT`).join(', ')}
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sales_orders_status (
    id INTEGER PRIMARY KEY CHECK (id = 1), importedAt TEXT NOT NULL, rowCount INTEGER NOT NULL
  ) STRICT`);
  const existing = new Set(db.prepare('PRAGMA table_info(sales_orders)').all().map(c => c.name));
  for (const column of columns) if (!existing.has(column)) db.exec(`ALTER TABLE sales_orders ADD COLUMN ${column} TEXT`);
  db.exec(`CREATE TABLE IF NOT EXISTS sales_format (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL) STRICT`);
  db.prepare('INSERT OR IGNORE INTO sales_format VALUES (1, 0)').run();
  addWorkbenchRoutes(app, db, localOnly, clock);

  app.get('/api/sales-orders', (req, res) => res.json(salesOrdersStatus(db)));
  app.post('/api/sales-orders/import', salesImportAccess, (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return res.status(400).json({ error: 'Upload one sales orders CSV as multipart form data.' });
    }
    upload(req, res, error => {
      if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        error: error.code === 'LIMIT_FILE_SIZE' ? 'Maximum file size is 25 MiB.' : 'Send one file in the sales orders input.',
      });
      next();
    });
  }, (req, res) => {
    if (!req.file) throw new ImportError('Select the Sales orders CSV.');
    const rows = readCsv(req.file, salesOrders);
    db.exec('BEGIN IMMEDIATE');
    try {
      resetDrafts(db);
      db.exec('DELETE FROM sales_orders');
      const insert = db.prepare(`INSERT INTO sales_orders (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const row of rows) insert.run(...row);
      const importedAt = new Date().toISOString();
      db.prepare('INSERT OR REPLACE INTO sales_orders_status VALUES (1, ?, ?)').run(importedAt, rows.length);
      db.prepare('UPDATE sales_format SET version = 2 WHERE id = 1').run();
      db.exec('COMMIT');
      res.json(salesOrdersStatus(db));
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  });
}
