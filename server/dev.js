import './runtime-env.js';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './app.js';
import { openDatabase } from './database.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const db = openDatabase(process.env.DATABASE_PATH ?? 'data/durapulse.sqlite');
const app = createApp(db, { serveStatic: false });
const server = createHttpServer(app);
const vite = await createViteServer({
  cacheDir: join(tmpdir(), 'durapulse-vite'),
  server: {
    middlewareMode: true,
    // Windows bind mounts do not reliably forward filesystem notifications.
    watch: { usePolling: true, interval: 500 },
    hmr: { server },
  },
  appType: 'spa',
});
app.use(vite.middlewares);
server.listen(port, host, () => console.log(`DuraPulse development mode: http://127.0.0.1:${port}`));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await vite.close();
  db.close();
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
