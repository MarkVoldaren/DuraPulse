import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { getSummary, replaceDatabase } from './database.js';
import { datasets, ImportError, validateImport } from './import.js';
import { addForecastRoutes } from './toro-route.js';
import { addToroSalesRoutes } from './toro-sales.js';
import { exportToroForecast } from './toro-export.js';
import { addSalesOrdersRoutes } from './sales-orders.js';
import { addDictionaryRoutes } from './dictionaries.js';
import { addPlantShippingRoutes } from './plant-shipping.js';
import { addQueueRoutes } from './queue-api.js';
import { addHistoryRoutes } from './toro-ship-history.js';
import { addAbcRoutes } from './abc-api.js';
import { captureWeeklyStockHealth } from './executive-stock-health.js';
import { addSiteAccess } from './site-access.js';

const maxFileSize = 25 * 1024 * 1024;
const upload = multer({
  limits: { fileSize: maxFileSize + 1, files: 3, fields: 0 },
  storage: multer.memoryStorage(),
}).fields(Object.keys(datasets).map(name => ({ name, maxCount: 1 })));

function isLocalRequest(req) {
  const host = req.get('host');
  const origin = req.get('origin');
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? '') &&
    (!origin || origin === `http://${host}`);
}

function localOnly(req, res, next) {
  if (!isLocalRequest(req)) {
    return res.status(403).json({ error: 'Open DuraPulse on localhost to perform this action.' });
  }
  next();
}

function sameOriginWrite(req, res, next) {
  if (req.get('origin') !== `https://${req.get('host')}`) {
    return res.status(403).json({ error: 'Submit this request from the DuraPulse page.' });
  }
  next();
}

export function createApp(db, { serveStatic = true, salesClock, queueClock, abcClock, siteAccess } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (siteAccess) {
    app.get('/healthz', (req, res) => {
      getSummary(db);
      res.set('Cache-Control', 'no-store').status(204).end();
    });
    addSiteAccess(app, siteAccess);
  }
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/database', (req, res) => res.json(getSummary(db)));

  // Hosted writes using this guard also pass the site sign-in check above.
  const writeAccess = siteAccess ? sameOriginWrite : localOnly;
  app.post('/api/import', writeAccess, (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return res.status(400).json({ error: 'Upload the three files as multipart form data.' });
    }
    upload(req, res, error => {
      if (error?.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Maximum file size is 25 MiB.', file: datasets[error.field]?.label });
      }
      if (error) {
        return res.status(400).json({ error: 'Send one file for each of the three CSV inputs.' });
      }
      next();
    });
  }, (req, res) => {
    res.json(replaceDatabase(db, validateImport(req.files), {
      clock: abcClock,
      onReplace: captureWeeklyStockHealth,
    }));
  });

  addForecastRoutes(app, db, isLocalRequest);
  addHistoryRoutes(app, db, writeAccess);
  addToroSalesRoutes(app, db, writeAccess);
  addSalesOrdersRoutes(app, db, writeAccess, salesClock);
  addPlantShippingRoutes(app, db, writeAccess);
  addDictionaryRoutes(app, db, writeAccess);
  addQueueRoutes(app, db, writeAccess, queueClock, abcClock);
  addAbcRoutes(app, db, writeAccess, abcClock);
  app.get('/api/exports/toro-forecast-16-week', (req, res) => {
    const { filename, csv } = exportToroForecast(db);
    res.attachment(filename).send(csv);
  });
  if (serveStatic) app.use(express.static(fileURLToPath(new URL('../dist/', import.meta.url))));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ImportError) {
      return res.status(400).json({ error: error.message, file: error.file, record: error.record });
    }
    console.error(error);
    res.status(500).json({ error: 'The database operation failed. Check the server log for details.' });
  });
  return app;
}
