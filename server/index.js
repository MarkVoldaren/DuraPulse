import './runtime-env.js';
import { createApp } from './app.js';
import { openDatabase } from './database.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const db = openDatabase(process.env.DATABASE_PATH ?? 'data/durapulse.sqlite');
const server = createApp(db).listen(port, host, () => {
  console.log(`DuraPulse listening on http://${host}:${server.address().port}`);
});

function shutdown() {
  server.close(() => db.close());
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
