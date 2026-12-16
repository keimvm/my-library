import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = process.cwd();
const STATE_DIR = path.join(ROOT, '.wrangler', 'e2e-state');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
const WORKERS = [
  { name: 'admin', port: 8787, inspectorPort: 9231, route: '/' },
  { name: 'viewer', port: 8788, inspectorPort: 9232, route: '/' },
  { name: 'mcp', port: 8789, inspectorPort: 9233, route: '/mcp' },
] as const;

function localArgs(name: typeof WORKERS[number]['name']) {
  return ['--env', 'local', '--config', `src/workers/${name}/wrangler.jsonc`, '--persist-to', STATE_DIR];
}

async function waitForServer(url: string, child: ChildProcess) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Worker at ${url} exited before startup: ${child.exitCode ?? child.signalCode}`);
    }
    try {
      const response = await fetch(url);
      await response.body?.cancel();
      return;
    } catch {
      await delay(300);
    }
  }
  throw new Error(`Timed out waiting for local worker at ${url}`);
}

export default async function globalSetup() {
  rmSync(STATE_DIR, { recursive: true, force: true });
  const options = { cwd: ROOT, env: { ...process.env, CI: '1' } };
  execFileSync(WRANGLER, ['d1', 'migrations', 'apply', 'my-library-db', '--local', ...localArgs('admin')], {
    ...options,
    stdio: ['pipe', 'inherit', 'inherit'],
    input: 'y\n',
  });

  const children: ChildProcess[] = [];
  async function stopWorkers() {
    for (const child of children) child.kill('SIGTERM');
    await delay(400);
    rmSync(STATE_DIR, { recursive: true, force: true });
  }

  try {
    // Start sequentially so the Admin Worker finishes SQLite WAL recovery before the others open the same database.
    for (const { name, port, inspectorPort, route } of WORKERS) {
      const child = spawn(WRANGLER, [
        'dev', ...localArgs(name),
        '--port', String(port),
        '--inspector-port', String(inspectorPort),
        '--ip', '127.0.0.1',
        '--show-interactive-dev-session=false',
      ], { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
      children.push(child);
      child.stderr.on('data', (chunk) => {
        const text = String(chunk);
        if (text.toLowerCase().includes('error') && !text.includes('401')) {
          process.stderr.write(`[wrangler:${port}] ${text}`);
        }
      });
      await waitForServer(`http://127.0.0.1:${port}${route}`, child);
    }
    return stopWorkers;
  } catch (error) {
    await stopWorkers();
    throw error;
  }
}
