import { spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
let child, stopping = false;
async function fingerprint(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const parts = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return fingerprint(path);
    const info = await stat(path);
    return `${path}:${info.mtimeMs}:${info.size}`;
  }));
  return parts.sort().join('|');
}
const current = async () => (await Promise.all(['server', 'shared'].map(fingerprint))).join('|');
function start() {
  child = spawn(process.execPath, ['server/dev.js'], { stdio: 'inherit', env: { ...process.env, NODE_ENV: 'development' } });
  child.on('error', error => console.error('Development server could not start:', error.message));
}
async function stopChild() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}
let previous = await current();
start();
async function poll() {
  if (stopping) return;
  try {
    const next = await current();
    if (next !== previous) {
      previous = next;
      console.log('Server/shared files changed. Restarting development server…');
      await stopChild();
      if (!stopping) start();
    }
  } catch (error) { console.error('Waiting for source files:', error.message); }
  if (!stopping) setTimeout(poll, 500);
}
setTimeout(poll, 500);
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await stopChild();
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
