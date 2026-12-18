import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { publish, PortalError } from './portal.mjs';

const maxBytes = 5 * 1024 * 1024;

function readHtml(file) {
  const stat = statSync(file);
  if (!/\.html?$/i.test(file) || !stat.isFile()) throw new Error();
  if (stat.size > maxBytes) throw new PortalError('HTML の上限は 5 MiB です。');
  const bytes = readFileSync(file);
  const html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (bytes.length > maxBytes || html.includes('\0') || !/<[a-z!][^>]*>/i.test(html)) throw new Error();
  return html;
}

function registration() {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: {
    client: string, file: string, title: string, project: string, 'request-id': string,
    summary: string, tag: { ...string, multiple: true },
  } });
  const { client, file, project, summary, tag: tags, 'request-id': id } = values;
  if (!['codex', 'claude-code'].includes(client) || !file || !project?.trim() ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
    throw new PortalError('--client、--file、--project、--request-id（UUID）を指定してください。');
  }
  const title = values.title ?? basename(file, extname(file));
  if (!title.trim() || title.length > 200 || project.length > 120 || summary?.length > 1000 ||
      tags?.length > 20 || tags?.some(tag => !tag.trim() || tag.length > 50)) {
    throw new PortalError('タイトル、プロジェクト名、概要、タグの入力を確認してください。');
  }
  return { title, project, summary, tags, source: client, idempotency_key: id.toLowerCase(), html: readHtml(file) };
}

function connection(client) {
  const path = join(homedir(), '.config/my-library/skills', client + '.json');
  const { portalUrl, viewerOrigin, clientId, clientSecret } = JSON.parse(readFileSync(path, 'utf8'));
  const portal = new URL(portalUrl);
  const viewer = new URL(viewerOrigin);
  if (portal.protocol !== 'https:' || portalUrl !== portal.origin + '/mcp' ||
      viewer.protocol !== 'https:' || viewerOrigin !== viewer.origin ||
      ![clientId, clientSecret].every(ref => typeof ref === 'string' && ref.startsWith('op://'))) {
    throw new Error();
  }

  const token = JSON.parse(execFileSync('op', ['inject', '--strict', '--in-file', path], {
    encoding: 'utf8', stdio: 'pipe', timeout: 90_000,
  }));
  if (![token.clientId, token.clientSecret].every(value => typeof value === 'string' && /^[!-~]+$/.test(value) && !value.includes('op://'))) {
    throw new Error();
  }
  return { portalUrl, viewerOrigin, clientId: token.clientId, clientSecret: token.clientSecret };
}

let message = '引数と HTML ファイルを確認してください。UTF-8 の .html または .htm が必要です。';
try {
  const args = registration();
  message = '~/.config/my-library/skills/ の接続設定と 1Password CLI の認証を確認してください。';
  const config = connection(args.source);
  message = '登録結果を確認できませんでした。同じ内容と登録キーで再試行してください。';
  console.log(JSON.stringify(await publish(config, args)));
} catch (error) {
  console.error(error instanceof PortalError ? error.message : message);
  process.exitCode = 1;
}
