import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import multer from 'multer';
import { maxForecastWorkbookMiB } from '../shared/toro-forecast.js';
import { createForecastSchema, forecastStatus, replaceForecast } from './toro-database.js';
import { maxSnapshotBytes, maxSnapshotMiB, SnapshotError, writeForecastSnapshot } from './toro-snapshot.js';

const maxForecastWorkbookBytes = maxForecastWorkbookMiB * 1024 * 1024;
const storage = multer.diskStorage({
  destination: (req, file, done) => done(null, req.forecastDirectory),
  filename: (req, file, done) => done(null, 'forecast-upload'),
});
const workbookUpload = multer({
  limits: { fileSize: maxForecastWorkbookBytes + 1, files: 1, fields: 0 },
  storage,
}).single('forecast');
const snapshotUpload = multer({
  limits: { fileSize: maxSnapshotBytes + 1, files: 1, fields: 0 },
  storage,
}).single('snapshot');

function passwordDigest(password) {
  return createHash('sha256').update(password).digest();
}

function requireForecastPassword(req, res, next) {
  const configured = process.env.RUNNING_ABC_SNAPSHOT_PASSWORD;
  if (!configured) {
    return res.status(503).json({ error: 'Configure RUNNING_ABC_SNAPSHOT_PASSWORD on the server.' });
  }
  const encoded = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
  let password;
  try {
    if (encoded) password = decodeURIComponent(encoded);
  } catch {
    // Malformed credentials receive the same response as an incorrect password.
  }
  if (!password || !timingSafeEqual(passwordDigest(password), passwordDigest(configured))) {
    return res.status(401).json({ error: 'Incorrect snapshot password.' });
  }
  next();
}

function stageForecast(inputPath, stagingPath, snapshot, res) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./toro-worker.js', import.meta.url), {
      workerData: { inputPath, stagingPath, snapshot },
    });
    const cancel = () => { void worker.terminate(); };
    let result;
    let failure;
    res.once('close', cancel);
    worker.on('message', message => { result = message; });
    worker.on('error', error => { failure = error; });
    worker.once('exit', code => {
      res.off('close', cancel);
      if (code === 0 && result) resolve(result);
      else reject(failure ?? new Error('Forecast worker stopped before completing.'));
    });
  });
}

export function addForecastRoutes(app, db, isLocalRequest) {
  createForecastSchema(db);
  let importing = false;
  app.get('/api/toro-forecast', (req, res) => res.json(forecastStatus(db)));

  const workbookAuth = (req, res, next) => {
    if (!req.get('authorization') && isLocalRequest(req) &&
        !req.get('x-forwarded-host') && !req.get('x-forwarded-for') &&
        !req.get('x-forwarded-proto') && !req.get('forwarded')) return next();
    return requireForecastPassword(req, res, next);
  };

  app.post('/api/toro-forecast/import', workbookAuth, importForecast(false));
  app.post('/api/toro-forecast/snapshot', requireForecastPassword, importForecast(true));
  app.get('/api/toro-forecast/snapshot', requireForecastPassword, async (req, res) => {
    const directory = await mkdtemp(join(tmpdir(), 'durapulse-toro-'));
    try {
      if (res.destroyed) return;
      const path = join(directory, 'snapshot.ndjson');
      const bytes = writeForecastSnapshot(db, path);
      if (bytes === null) return res.status(404).json({ error: 'No Toro forecast has been imported yet.' });
      res.attachment('toro-forecast-snapshot.ndjson').type('application/x-ndjson');
      res.set('Content-Length', String(bytes));
      await pipeline(createReadStream(path), res);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof SnapshotError) return res.status(413).json({ error: error.message });
      throw error;
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  function importForecast(snapshot) {
    const upload = snapshot ? snapshotUpload : workbookUpload;
    const extension = snapshot ? '.ndjson' : '.xlsx';
    const label = snapshot ? 'Toro forecast snapshot' : 'Toro workbook';
    const limit = snapshot ? maxSnapshotMiB : maxForecastWorkbookMiB;
    return async (req, res) => {
      if (importing) return res.status(409).json({ error: 'A Toro forecast import is already in progress.' });
      if (!req.is('multipart/form-data')) {
        return res.status(400).json({ error: `Upload one ${label} (${extension}) as multipart form data.` });
      }
      importing = true;
      let directory;
      let response;
      let status = 200;
      try {
        directory = await mkdtemp(join(tmpdir(), 'durapulse-toro-'));
        req.forecastDirectory = directory;
        if (res.destroyed) return;
        await new Promise((resolve, reject) => {
          upload(req, res, error => error ? reject(error) : resolve());
        });
        if (res.destroyed) return;
        if (!req.file?.originalname.toLowerCase().endsWith(extension)) {
          status = 400;
          response = { error: `Select one ${label} (${extension}).` };
        } else {
          const stagingPath = join(directory, 'staging.sqlite');
          const result = await stageForecast(req.file.path, stagingPath, snapshot, res);
          await unlink(req.file.path);
          if (res.destroyed) return;
          if (result.ok) {
            response = replaceForecast(db, stagingPath);
          } else {
            status = 400;
            response = { error: result.error, file: req.file.originalname };
          }
        }
      } catch (error) {
        if (res.destroyed) return;
        if (error.code === 'LIMIT_FILE_SIZE') {
          status = 413;
          response = { error: `Maximum ${label} size is ${limit} MiB.` };
        } else if (error instanceof multer.MulterError) {
          status = 400;
          response = { error: 'Send one file in the forecast input.' };
        } else {
          throw error;
        }
      } finally {
        try {
          if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        } finally {
          importing = false;
        }
      }
      if (!res.destroyed) res.status(status).json(response);
    };
  }
}
