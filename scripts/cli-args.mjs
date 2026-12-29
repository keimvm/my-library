import { parseArgs } from 'node:util';

/**
 * @template {import('node:util').ParseArgsOptionsConfig} Options
 * @param {string[]} args
 * @param {Options} options
 * @param {string} usage
 */
export function parseStrictArgs(args, options, usage, env = process.env) {
  // npm can consume --dry-run or --config before the script runs. 'viewer' is also a built-in npm setting.
  const misplaced = Object.keys(options).some((name) =>
    name !== 'viewer' && env[`npm_config_${name.replaceAll('-', '_')}`]);
  if (misplaced || env.npm_config_dry_run || env.npm_config_dryrun) {
    throw new Error(`npm run でオプションを渡すときは、コマンド名の後に -- を挟んでください。\n${usage}`);
  }
  try {
    const { values } = parseArgs({ args, options: { ...options, help: { type: 'boolean', short: 'h' } } });
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string' && !value.trim()) throw new Error(`--${name} に空の値は指定できません。\n${usage}`);
    }
    return values;
  } catch (error) {
    if (!error.code?.startsWith('ERR_PARSE_ARGS')) throw error;
    throw new Error(`引数を確認してください。オプション名または値の指定に誤りがあります。\n${usage}`, { cause: error });
  }
}
