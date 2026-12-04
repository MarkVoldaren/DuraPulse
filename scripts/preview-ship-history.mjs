// Isolated preview: supplied files are read only when explicitly passed here.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { importHistory, parseHistoryFile } from '../server/toro-ship-history.js';

const db = openDatabase(':memory:');
const app = createApp(db);
for (const [index, path] of process.argv.slice(2, 4).entries()) {
  importHistory(db, parseHistoryFile({ originalname: basename(path), buffer: readFileSync(path) }, index === 1), basename(path), index === 1);
}
const server = app.listen(3104, '127.0.0.1', () => console.log('Isolated Toro Ship History preview: http://127.0.0.1:3104'));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => db.close()));
