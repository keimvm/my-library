import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workerOrigins } from './origins.js';

const ROOT = process.cwd();
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
const WORKERS = ['admin', 'viewer', 'mcp'] as const;

async function waitForServer(url: string, child: ChildProcess) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Worker at ${url} exited before startup: ${child.exitCode ?? child.signalCode}`);
    }
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.status === 401) return;
    } catch (error) {
      if (!(error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))) throw error;
    }
    await delay(300);
  }
  throw new Error(`Timed out waiting for local worker at ${url}`);
}

export default async function globalSetup() {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'my-library-e2e-'));
  const localArgs = (name: typeof WORKERS[number]) => [
    '--env', 'local', '--config', `src/workers/${name}/wrangler.jsonc`, '--persist-to', stateDir,
  ];
  const listeners = WORKERS.map(() => createServer());
  const children: ChildProcess[] = [];
  async function stopWorkers() {
    for (const server of listeners) {
      if (server.listening) server.close();
    }
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (child.kill('SIGTERM')) await once(child, 'exit');
    }));
    rmSync(stateDir, { recursive: true, force: true });
  }

  try {
    const options = { cwd: ROOT, env: { ...process.env, CI: '1' } };
    execFileSync(WRANGLER, ['d1', 'migrations', 'apply', 'my-library-db', '--local', ...localArgs('admin')], {
      ...options,
      stdio: ['pipe', 'inherit', 'inherit'],
      input: 'y\n',
    });

    // Playwright test workers inherit the environment from global setup.
    const ports = await Promise.all(listeners.map(async (server, index) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No local port for Worker');
      process.env[`E2E_${WORKERS[index].toUpperCase()}_PORT`] = String(address.port);
      return address.port;
    }));
    const vars = Object.entries(workerOrigins()).flatMap(([key, value]) => ['--var', `${key}:${value}`]);

    // Start sequentially so the Admin Worker finishes SQLite WAL recovery before the others open the same database.
    for (const [index, name] of WORKERS.entries()) {
      const port = ports[index];
      const route = name === 'mcp' ? '/mcp' : '/';
      listeners[index].close();
      await once(listeners[index], 'close');
      const child = spawn(WRANGLER, [
        'dev', ...localArgs(name), ...vars,
        '--port', String(port),
        '--inspector-port', '0',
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
