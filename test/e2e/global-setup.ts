import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const STATE_DIR = path.join(ROOT, '.wrangler', 'e2e-state');

async function waitForServer(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      // 401 is expected because unauthenticated access is rejected!
      if (res.status > 0) return;
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for local worker at ${url}`);
}

export default async function globalSetup() {
  rmSync(STATE_DIR, { recursive: true, force: true });

  const wranglerBin = path.join(ROOT, 'node_modules', '.bin', 'wrangler');

  execFileSync(
    wranglerBin,
    [
      'd1',
      'migrations',
      'apply',
      'my-library-db',
      '--local',
      '--env',
      'local',
      '--config',
      'src/workers/admin/wrangler.jsonc',
      '--persist-to',
      STATE_DIR,
    ],
    {
      cwd: ROOT,
      stdio: ['pipe', 'inherit', 'inherit'],
      input: 'y\n',
      env: { ...process.env, CI: '1' },
    },
  );

  const procs: ChildProcess[] = [];

  const spawnWorker = (configPath: string, port: number, inspectorPort: number) => {
    const child = spawn(
      wranglerBin,
      [
        'dev',
        '--env',
        'local',
        '--config',
        configPath,
        '--persist-to',
        STATE_DIR,
        '--port',
        String(port),
        '--inspector-port',
        String(inspectorPort),
        '--ip',
        '127.0.0.1',
        '--show-interactive-dev-session=false',
      ],
      {
        cwd: ROOT,
        stdio: 'pipe',
        env: { ...process.env, CI: '1' },
      },
    );
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      if (text.toLowerCase().includes('error') && !text.includes('401')) {
        process.stderr.write(`[wrangler:${port}] ${text}`);
      }
    });
    procs.push(child);
    return child;
  };

  // Start Admin Worker first and wait for it to finish SQLite WAL setup before starting Viewer & MCP Workers,
  // avoiding simultaneous SQLite recovery contention on the shared --persist-to state directory.
  spawnWorker('src/workers/admin/wrangler.jsonc', 8787, 9231);
  try {
    await waitForServer('http://127.0.0.1:8787/');
    spawnWorker('src/workers/viewer/wrangler.jsonc', 8788, 9232);
    await waitForServer('http://127.0.0.1:8788/');
    spawnWorker('src/workers/mcp/wrangler.jsonc', 8789, 9233);
    await waitForServer('http://127.0.0.1:8789/mcp');
  } catch (error) {
    for (const proc of procs) proc.kill('SIGTERM');
    throw error;
  }

  return async () => {
    for (const proc of procs) {
      proc.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 400));
    rmSync(STATE_DIR, { recursive: true, force: true });
  };
}
