import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCliArgs as parseAccess } from '../../scripts/apply-access.mjs';
import { parseCliArgs as parsePortal } from '../../scripts/apply-mcp-portal.mjs';
import { parseCliArgs as parseBackup } from '../../scripts/backup.mjs';
import { parseCliArgs as parseProduction } from '../../scripts/check-production.mjs';

// Run just the parsers, without loading configuration or contacting Cloudflare.
for (const [name, read, values, flags] of [
  ['apply-access', parseAccess, ['config'], ['dry-run']],
  ['apply-mcp-portal', parsePortal, ['config', 'created-tokens-out'], ['dry-run', 'tokens-and-dns-only', 'skip-sync']],
  ['check-production', parseProduction, ['admin', 'viewer', 'mcp', 'portal', 'sample-doc-id', 'account-id', 'bucket'],
    ['check-r2', 'skip-mcp-oauth-discovery']],
  ['backup', parseBackup, ['out', 'database', 'bucket'], []],
] as const) {
  test(`${name} rejects typos, missing values and empty values instead of using a default`, () => {
    const parse = (argv: string[]) => read(argv, {});
    const invalid = [['--dryrun'], ['--no-dry-run'], ['--unknown', 'x'], ['-x'], ['stray'], ['--', '--help'], ['--help=true']];
    for (const option of values) {
      invalid.push([`--${option}`], [`--${option}`, '--help'], [`--${option}`, ''], [`--${option}`, ' '], [`--${option}=`]);
      assert.partialDeepStrictEqual(parse([`--${option}`, 'given']), { [option]: 'given' });
      assert.partialDeepStrictEqual(parse([`--${option}=-given`]), { [option]: '-given' });
    }
    for (const flag of flags) {
      invalid.push([`--${flag}=false`], [`--${flag}`, 'false'], [`--no-${flag}`]);
      assert.partialDeepStrictEqual(parse([]), { [flag]: false });
      assert.partialDeepStrictEqual(parse([`--${flag}`]), { [flag]: true });
    }
    for (const argv of invalid) {
      assert.throws(() => parse(argv), { message: new RegExp(`使い方: node scripts/${name}\\.mjs`) }, JSON.stringify(argv));
    }
    assert.equal(parse([]).help, undefined);
    for (const help of ['--help', '-h']) assert.equal(parse([help]).help, true);
  });
}

test('an option consumed by npm cannot change the target or scope of an apply', () => {
  for (const parse of [parseAccess, parsePortal]) {
    assert.throws(() => parse([], { npm_config_dry_run: 'true' }), /-- を挟んでください/);
    assert.throws(() => parse([], { npm_config_dryrun: 'true' }), /-- を挟んでください/);
    assert.throws(() => parse([], { npm_config_config: 'other.json' }), /-- を挟んでください/);
    assert.equal(parse(['--dry-run'], {})['dry-run'], true);
  }
  assert.throws(() => parsePortal([], { npm_config_tokens_and_dns_only: 'true' }), /-- を挟んでください/);
  assert.equal(parseProduction(['--viewer', 'url'], { npm_config_viewer: 'browser' }).viewer, 'url');
});

test('a missing --created-tokens-out path never swallows --dry-run', () => {
  assert.throws(() => parsePortal(['--created-tokens-out', '--dry-run'], {}), /引数を確認してください/);
  assert.throws(() => parsePortal(['--dry-run', '--created-tokens-out'], {}), /引数を確認してください/);
  assert.throws(() => parsePortal(['--created-tokens-out=', '--dry-run'], {}), /--created-tokens-out に空の値/);
  const args = parsePortal(['--created-tokens-out', 'tokens.secret.json', '--dry-run'], {});
  assert.equal(args['created-tokens-out'], 'tokens.secret.json');
  assert.equal(args['dry-run'], true);
});

test('defaults apply only to omitted options, and an explicit option wins over the environment', () => {
  const access = { MY_LIBRARY_ACCESS_CONFIG: '/private/access.json' };
  assert.equal(parseAccess([], {}).config, 'config/access.local.json');
  assert.equal(parseAccess([], { MY_LIBRARY_ACCESS_CONFIG: '' }).config, 'config/access.local.json');
  assert.equal(parseAccess([], access).config, '/private/access.json');
  assert.equal(parseAccess(['--config', 'other.json'], access).config, 'other.json');
  assert.throws(() => parseAccess(['--config', ''], access), /--config に空の値/);

  assert.equal(parsePortal([], {}).config, 'config/mcp-portal.local.json');
  assert.equal(parsePortal([], {})['created-tokens-out'], undefined);

  const production = {
    MY_LIBRARY_API_URL: 'https://admin.invalid',
    MY_LIBRARY_VIEWER_URL: 'https://viewer.invalid',
    MY_LIBRARY_MCP_URL: 'https://mcp.invalid',
    MY_LIBRARY_PORTAL_URL: '',
    CLOUDFLARE_ACCOUNT_ID: 'account-from-env',
  };
  const checks = parseProduction(['--viewer', 'https://other.invalid'], production);
  assert.equal(checks.admin, 'https://admin.invalid');
  assert.equal(checks.viewer, 'https://other.invalid');
  assert.equal(checks.mcp, 'https://mcp.invalid');
  assert.equal(checks.portal, undefined);
  assert.equal(checks['account-id'], 'account-from-env');
  assert.equal(checks['sample-doc-id'], 'nonexistent123456');
  assert.equal(checks.bucket, 'my-library-documents');
  assert.throws(() => parseProduction(['--mcp', ''], production), /--mcp に空の値/);

  const backup = parseBackup([], {});
  assert.match(backup.out, /^backups\/\d{8}-\d{6}$/);
  assert.equal(backup.database, 'my-library-db');
  assert.equal(backup.bucket, 'my-library-documents');
});
