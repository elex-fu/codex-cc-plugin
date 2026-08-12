/** Version-adaptive Codex plugin CLI command and output boundary. */

import { execFile } from 'node:child_process';

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {{codexHome?:string,timeoutMs?:number,signal?:AbortSignal,env?:Record<string,string|undefined>}} [options]
 */
export function runCodexPluginCommand(executable, args, options = {}) {
  return new Promise((resolve) => {
    execFile(executable, args, {
      env: {
        ...process.env,
        ...(options.env ?? {}),
        ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}),
      },
      encoding: 'utf8',
      maxBuffer: 2_097_152,
      timeout: options.timeoutMs ?? 30_000,
      signal: options.signal,
    }, (error, stdout, stderr) => {
      const exitCode = typeof (/** @type {NodeJS.ErrnoException & {code?:unknown}} */ (error))?.code === 'number'
        ? /** @type {number} */ ((/** @type {{code:number}} */ (error)).code)
        : error ? 1 : 0;
      resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** @param {string} help */
function advertisesJson(help) {
  return /^\s*--json(?:\s|$)/m.test(help);
}

/**
 * @param {string} executable
 * @param {{run?:typeof runCodexPluginCommand}} [deps]
 */
export async function detectCodexPluginSurface(executable, { run = runCodexPluginCommand } = {}) {
  if (typeof executable !== 'string' || executable.length === 0) throw new Error('Codex executable is required');
  const versionResult = await run(executable, ['--version']);
  const pluginHelp = await run(executable, ['plugin', 'list', '--help']);
  const marketplaceHelp = await run(executable, ['plugin', 'marketplace', 'list', '--help']);
  if (versionResult.exitCode !== 0 || pluginHelp.exitCode !== 0 || marketplaceHelp.exitCode !== 0) {
    throw new Error('Codex plugin surface probe failed');
  }
  const version = /codex-cli\s+([^\s]+)/.exec(versionResult.stdout)?.[1];
  if (!version) throw new Error('Codex plugin surface probe failed: version is unrecognized');
  return Object.freeze({
    version,
    plugin_list_json: advertisesJson(pluginHelp.stdout),
    marketplace_list_json: advertisesJson(marketplaceHelp.stdout),
  });
}

/** @param {{plugin_list_json:boolean}} surface @param {string} [marketplace] */
export function buildPluginListArgs(surface, marketplace) {
  const args = ['plugin', 'list'];
  if (marketplace) args.push('--marketplace', marketplace);
  if (surface.plugin_list_json) args.push('--json');
  return args;
}

/** @param {{marketplace_list_json:boolean}} surface */
export function buildMarketplaceListArgs(surface) {
  return ['plugin', 'marketplace', 'list', ...(surface.marketplace_list_json ? ['--json'] : [])];
}

/** @param {string} stdout @param {{json:boolean}} options */
export function parseMarketplaceList(stdout, { json }) {
  if (json) {
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { throw new Error('unsupported marketplace JSON output'); }
    const values = Array.isArray(parsed) ? parsed : parsed?.marketplaces;
    if (!Array.isArray(values)) throw new Error('unsupported marketplace JSON output');
    return values.map((entry) => {
      const name = entry?.name;
      const root = entry?.root ?? entry?.path ?? entry?.snapshot_root;
      if (typeof name !== 'string' || typeof root !== 'string') throw new Error('unsupported marketplace JSON output');
      return { name, root };
    });
  }
  if (/^No configured plugin marketplaces\.\s*$/m.test(stdout.trim())) return [];
  const entries = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const match = /^([^\t]+)\t(.+)$/.exec(line);
    return match ? { name: match[1], root: match[2] } : null;
  });
  if (entries.length === 0 || entries.some((entry) => entry === null)) throw new Error('unrecognized marketplace list output');
  return /** @type {Array<{name:string,root:string}>} */ (entries);
}

/** @param {string} stdout @param {{json:boolean}} options */
export function parsePluginList(stdout, { json }) {
  if (json) {
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { throw new Error('unsupported plugin JSON output'); }
    const grouped = !Array.isArray(parsed)
      && (Array.isArray(parsed?.installed) || Array.isArray(parsed?.available));
    const values = Array.isArray(parsed)
      ? parsed.map(/** @param {Record<string, any>} entry */ (entry) => ({ entry, defaultInstalled: undefined }))
        : Array.isArray(parsed?.plugins)
        ? parsed.plugins.map(/** @param {Record<string, any>} entry */ (entry) => ({ entry, defaultInstalled: undefined }))
        : [
            ...(Array.isArray(parsed?.installed) ? parsed.installed.map(/** @param {Record<string, any>} entry */ (entry) => ({ entry, defaultInstalled: true })) : []),
            ...(Array.isArray(parsed?.available) ? parsed.available.map(/** @param {Record<string, any>} entry */ (entry) => ({ entry, defaultInstalled: false })) : []),
          ];
    if (values.length === 0 && !grouped) throw new Error('unsupported plugin JSON output');
    return values.map(/** @param {{entry:Record<string, any>, defaultInstalled:boolean|undefined}} item */ ({ entry, defaultInstalled }) => {
      const pluginId = entry?.pluginId;
      const name = entry?.name
        ?? (typeof pluginId === 'string' ? pluginId.split('@')[0] : undefined);
      const marketplace = entry?.marketplace
        ?? entry?.marketplace_name
        ?? entry?.marketplaceName
        ?? (typeof pluginId === 'string' && pluginId.includes('@') ? pluginId.slice(pluginId.indexOf('@') + 1) : undefined);
      const installed = typeof entry?.installed === 'boolean' ? entry.installed : defaultInstalled;
      if (typeof name !== 'string' || typeof marketplace !== 'string' || typeof installed !== 'boolean') {
        throw new Error('unsupported plugin JSON output');
      }
      return { name, marketplace, installed, enabled: entry.enabled === true };
    });
  }
  if (/^No marketplace plugins found\.\s*$/m.test(stdout.trim())) return [];
  const entries = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s{2}([^@\s]+)@([^\s]+) \((installed, enabled|installed, disabled|not installed)\)$/.exec(line);
    if (!match) continue;
    entries.push({
      name: match[1],
      marketplace: match[2],
      installed: match[3] !== 'not installed',
      enabled: match[3] === 'installed, enabled',
    });
  }
  if (entries.length === 0) throw new Error('unrecognized plugin list output');
  return entries;
}
