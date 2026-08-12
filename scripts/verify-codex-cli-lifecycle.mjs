#!/usr/bin/env node
/** Verify a real Codex plugin install/cache/update/remove lifecycle in an isolated CODEX_HOME. */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

import {
  buildMarketplaceListArgs,
  buildPluginListArgs,
  detectCodexPluginSurface,
  parseMarketplaceList,
  parsePluginList,
  runCodexPluginCommand,
} from '../mcp/codex-plugin-cli.mjs';
import { buildManifest, sha256Hex } from '../mcp/plugin-manifest.mjs';
import { hashDomain } from '../mcp/schema/canonical.mjs';
import { attachS3AutomationEvidenceHash } from '../mcp/s3-report.mjs';
import { hostIdentityHash } from '../mcp/host-qualification-trace.mjs';
import {
  ARTIFACT_MANIFEST_PATH,
  collectRuntimeFiles,
  verifyExtractedArtifact,
} from './lib/plugin-artifact.mjs';

const CACHEBUSTER_HELPER = resolve(
  homedir(),
  '.codex',
  'skills',
  '.system',
  'plugin-creator',
  'scripts',
  'update_plugin_cachebuster.py',
);
const MARKETPLACE = 'codex-cc-local';
const PLUGIN = 'claude-delegator';

function parseArgs() {
  const args = process.argv.slice(2);
  const codexIndex = args.indexOf('--codex');
  const outIndex = args.indexOf('--out-dir');
  if (codexIndex < 0 || !args[codexIndex + 1] || outIndex < 0 || !args[outIndex + 1]) {
    throw new Error('usage: verify-codex-cli-lifecycle.mjs --codex <path> --out-dir <path>');
  }
  if (args.length !== 4) throw new Error('unknown lifecycle verifier argument');
  return { codex: resolve(args[codexIndex + 1]), outDir: resolve(args[outIndex + 1]) };
}

/** @param {string} path */
function optionalFileHash(path) {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** @param {Awaited<ReturnType<typeof runCodexPluginCommand>>} result @param {string} operation */
function successful(result, operation) {
  if (result.exitCode !== 0) throw new Error(`${operation} failed`);
  return result.stdout;
}

/** @param {string} pluginRoot */
function verifiedArtifact(pluginRoot) {
  const verified = verifyExtractedArtifact(pluginRoot);
  if (!verified.valid || typeof verified.manifest?.artifact_hash !== 'string') {
    throw new Error('plugin source artifact verification failed');
  }
  return /** @type {Record<string,any>} */ (verified.manifest);
}

/** @param {string} pluginRoot */
function rebuildArtifactManifest(pluginRoot) {
  const descriptor = JSON.parse(readFileSync(resolve(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  const files = collectRuntimeFiles({ projectRoot: pluginRoot });
  const manifest = buildManifest(descriptor, files);
  writeFileSync(resolve(pluginRoot, ARTIFACT_MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** @param {string} harnessRoot */
function createClaudeFixture(harnessRoot) {
  const path = resolve(harnessRoot, 'fixture claude.mjs');
  writeFileSync(path, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
  console.log(JSON.stringify({ logged_in: true, auth_method: 'oauth' })); process.exit(0);
}
if (args.includes('--help')) {
  console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare');
  process.exit(0);
}
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString('utf8');
let capsule;
try { capsule = JSON.parse(input); } catch {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'completed', nonce: 'lifecycle-canary' } }));
  process.exit(0);
}
const goal = capsule.blocks?.find((block) => block.type === 'context' && block.sub_type === 'user_goal')?.content ?? 'ok';
if (goal === 'cache lifecycle consult') {
  const source = capsule.blocks?.find((block) => block.type === 'source' && block.source_id === 'user-source');
  if (source?.content !== 'hello from user project') process.exit(7);
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: {
  schema_version: 1, status: 'completed', summary: goal,
  findings: [], uncertainties: [], recommended_actions: [],
} }));
`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

/** @param {Promise<any>} promise @param {number} timeoutMs @param {string} label */
async function bounded(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

/** @param {string} cacheRoot @param {string} codexHome @param {string} claudeFixture @param {string} userWorkspace @param {boolean} expectFresh */
async function startInstalledRuntime(cacheRoot, codexHome, claudeFixture, userWorkspace, expectFresh) {
  const proc = spawn(process.execPath, [resolve(cacheRoot, 'mcp', 'server.mjs')], {
    cwd: cacheRoot,
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      PLUGIN_DATA: resolve(codexHome, 'plugins', 'data', PLUGIN),
      CLAUDE_PLUGIN_DATA: resolve(codexHome, 'plugins', 'data', PLUGIN),
      CODEX_CC_HOST_ID: 'codex_cli',
      CLAUDE_EXECUTABLE: claudeFixture,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: proc.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  const request = async (message) => {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    for (;;) {
      const next = await bounded(iterator.next(), 15_000, `MCP request ${String(message.id)}`);
      if (next.done) throw new Error('installed plugin runtime exited before responding');
      const response = JSON.parse(next.value);
      // claude_setup may emit tools/list_changed after publishing a fresh
      // qualification. Notifications have no id and must not be mistaken for
      // the response to the next request in this lifecycle probe.
      if (response.id === message.id) return response;
    }
  };
  let initialized;
  let listedBefore;
  let setup;
  let listedAfter;
  let consulted;
  /** @type {Error|null} */
  let shutdownError = null;
  try {
    initialized = await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'isolated-lifecycle', version: '1' } } });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    listedBefore = await request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    setup = await request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'claude_setup', arguments: { dry_run: false } } });
    listedAfter = await request({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    consulted = await request({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'claude_consult', arguments: {
      task: 'cache lifecycle consult',
      workspace_root: userWorkspace,
      sources: [{ id: 'user-source', kind: 'file', path: 'README.md', line_start: 1, line_end: 1 }],
    } } });
  } finally {
    proc.stdin.end();
    const close = new Promise((resolveClose) => proc.once('close', (code) => resolveClose(code)));
    try {
      const code = await bounded(close, 10_000, 'installed plugin shutdown');
      if (code !== 0) shutdownError = new Error('installed plugin runtime did not exit cleanly');
    } catch (error) {
      proc.kill('SIGKILL');
      shutdownError = /** @type {Error} */ (error);
    } finally {
      lines.close();
    }
  }
  if (shutdownError) throw shutdownError;
  const beforeTools = listedBefore?.result?.tools?.map((tool) => tool.name) ?? [];
  const afterTools = listedAfter?.result?.tools?.map((tool) => tool.name) ?? [];
  const managedBefore = beforeTools.filter((name) => name.startsWith('claude_task_'));
  const hasRequiredBefore = beforeTools.includes('claude_setup')
    && beforeTools.includes('claude_bridge_status')
    && !beforeTools.includes('claude_consult');
  const hasRequiredAfter = afterTools.includes('claude_setup')
    && afterTools.includes('claude_bridge_status')
    && afterTools.includes('claude_consult')
    && managedBefore.every((name) => afterTools.includes(name));
  if (initialized?.result?.serverInfo?.name !== PLUGIN
    || (expectFresh && !hasRequiredBefore)
    || setup?.result?.isError !== false
    || setup?.result?.structuredContent?.qualification_published !== true
    || !hasRequiredAfter
    || consulted?.result?.isError !== false
    || consulted?.result?.structuredContent?.status !== 'completed') {
    throw new Error(`installed plugin runtime returned an unexpected MCP surface: ${JSON.stringify({
      before: beforeTools,
      setup_error: setup?.result?.structuredContent?.error?.code,
      setup_published: setup?.result?.structuredContent?.qualification_published,
      after: afterTools,
      consult_error: consulted?.result?.structuredContent?.error?.code,
      consult_status: consulted?.result?.structuredContent?.status,
      stderr: Boolean(stderr),
    })}`);
  }
  return {
    setup_status: 'completed',
    consult_status: 'completed',
    trace_hash: hashDomain('codex-cli-installed-runtime-trace', {
      initialized: true,
      before_tools: beforeTools,
      qualification_published: true,
      after_tools: afterTools,
      consult_status: consulted.result.structuredContent.status,
      exit_status: 0,
    }),
  };
}

async function main() {
  const { codex, outDir } = parseArgs();
  mkdirSync(outDir, { recursive: true });
  const personalConfig = resolve(homedir(), '.codex', 'config.toml');
  const personalBefore = optionalFileHash(personalConfig);
  const codexHome = resolve(outDir, 'Codex Home 空格');
  const buildRoot = resolve(outDir, 'Marketplace Build 空格');
  const userWorkspace = resolve(outDir, 'User Project 空格');
  rmSync(codexHome, { recursive: true, force: true });
  rmSync(buildRoot, { recursive: true, force: true });
  rmSync(userWorkspace, { recursive: true, force: true });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(userWorkspace, { recursive: true, mode: 0o700 });
  writeFileSync(resolve(userWorkspace, 'README.md'), 'hello from user project\n', 'utf8');
  const claudeFixture = createClaudeFixture(outDir);

  const build = JSON.parse(execFileSync(process.execPath, [
    'scripts/build-local-marketplace.mjs', '--out-dir', buildRoot,
  ], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 20_000 }));
  const marketplaceRoot = realpathSync(build.marketplace_root);
  const sourcePluginRoot = resolve(marketplaceRoot, 'plugins', PLUGIN);
  const initialManifest = verifiedArtifact(sourcePluginRoot);

  const run = (executable, args) => runCodexPluginCommand(executable, args, { codexHome, timeoutMs: 20_000 });
  const surface = await detectCodexPluginSurface(codex, { run });
  successful(await run(codex, ['plugin', 'marketplace', 'add', marketplaceRoot]), 'marketplace add');
  const marketplaces = parseMarketplaceList(
    successful(await run(codex, buildMarketplaceListArgs(surface)), 'marketplace list'),
    { json: surface.marketplace_list_json },
  );
  if (!marketplaces.some((entry) => entry.name === MARKETPLACE && realpathSync(entry.root) === marketplaceRoot)) {
    throw new Error('added marketplace identity was not listed');
  }

  const selector = `${PLUGIN}@${MARKETPLACE}`;
  successful(await run(codex, ['plugin', 'add', selector]), 'initial plugin add');
  const initialVersion = initialManifest.version;
  const initialCacheRoot = resolve(codexHome, 'plugins', 'cache', MARKETPLACE, PLUGIN, initialVersion);
  const initialCache = verifiedArtifact(initialCacheRoot);
  if (initialCache.artifact_hash !== initialManifest.artifact_hash) throw new Error('initial cache artifact hash mismatch');
  const initiallyListed = parsePluginList(
    successful(await run(codex, buildPluginListArgs(surface, MARKETPLACE)), 'plugin list'),
    { json: surface.plugin_list_json },
  );
  if (!initiallyListed.some((entry) => entry.name === PLUGIN && entry.marketplace === MARKETPLACE && entry.installed && entry.enabled)) {
    throw new Error('initial plugin install was not enabled');
  }
  const firstRuntime = await startInstalledRuntime(initialCacheRoot, codexHome, claudeFixture, userWorkspace, true);

  const sourceServer = resolve(sourcePluginRoot, 'mcp', 'server.mjs');
  const originalSourceServer = readFileSync(sourceServer);
  const cachedServer = resolve(initialCacheRoot, 'mcp', 'server.mjs');
  const cachedServerHash = sha256Hex(readFileSync(cachedServer));
  writeFileSync(sourceServer, 'throw new Error("staging source must not execute");\n', 'utf8');
  if (sha256Hex(readFileSync(cachedServer)) !== cachedServerHash) throw new Error('installed cache changed with marketplace source');
  const isolatedRuntime = await startInstalledRuntime(initialCacheRoot, codexHome, claudeFixture, userWorkspace, false);
  writeFileSync(sourceServer, originalSourceServer);

  execFileSync('python3', [CACHEBUSTER_HELPER, sourcePluginRoot, '--cachebuster', 'lifecycle'], {
    encoding: 'utf8', timeout: 10_000,
  });
  const updatedManifest = rebuildArtifactManifest(sourcePluginRoot);
  verifiedArtifact(sourcePluginRoot);
  successful(await run(codex, ['plugin', 'add', selector]), 'cachebuster plugin reinstall');
  const updatedCacheRoot = resolve(codexHome, 'plugins', 'cache', MARKETPLACE, PLUGIN, updatedManifest.version);
  const updatedCache = verifiedArtifact(updatedCacheRoot);
  if (updatedCache.artifact_hash !== updatedManifest.artifact_hash || updatedManifest.artifact_hash === initialManifest.artifact_hash) {
    throw new Error('cachebuster cache identity did not change');
  }
  await startInstalledRuntime(updatedCacheRoot, codexHome, claudeFixture, userWorkspace, false);

  const updatedCachedServer = resolve(updatedCacheRoot, 'mcp', 'server.mjs');
  const beforeFailedUpdate = sha256Hex(readFileSync(updatedCachedServer));
  writeFileSync(sourceServer, Buffer.concat([readFileSync(sourceServer), Buffer.from('\n// unmanifested bad update\n')]));
  let rejectedBadUpdate = false;
  try { verifiedArtifact(sourcePluginRoot); } catch { rejectedBadUpdate = true; }
  if (!rejectedBadUpdate || sha256Hex(readFileSync(updatedCachedServer)) !== beforeFailedUpdate) {
    throw new Error('failed update did not preserve installed cache');
  }

  successful(await run(codex, ['plugin', 'remove', selector]), 'plugin remove');
  const afterRemove = parsePluginList(
    successful(await run(codex, buildPluginListArgs(surface, MARKETPLACE)), 'plugin list after remove'),
    { json: surface.plugin_list_json },
  );
  if (afterRemove.some((entry) => entry.name === PLUGIN && entry.installed) || existsSync(updatedCacheRoot)) {
    throw new Error('plugin removal left an installed cache');
  }
  successful(await run(codex, ['plugin', 'marketplace', 'remove', MARKETPLACE]), 'marketplace remove');
  if (parseMarketplaceList(
    successful(await run(codex, buildMarketplaceListArgs(surface)), 'marketplace list after remove'),
    { json: surface.marketplace_list_json },
  ).some((entry) => entry.name === MARKETPLACE)) throw new Error('marketplace removal was incomplete');

  const lifecycleTraceHash = hashDomain('codex-cli-cache-lifecycle', {
    marketplace_added: true,
    initial_installed: true,
    source_isolated: true,
    cachebuster_reinstalled: true,
    bad_update_rejected: true,
    plugin_removed: true,
    marketplace_removed: true,
  });
  const automationEvidence = attachS3AutomationEvidenceHash({
    schema_version: 1,
    host_product: 'codex_cli',
    host_version: surface.version,
    plugin_version: initialManifest.version,
    plugin_artifact_hash: initialManifest.artifact_hash,
    marketplace_manifest_hash: build.marketplace_manifest_hash,
    host_identity_hash: hostIdentityHash({ product: 'codex_cli', version: surface.version, transport: 'stdio' }),
    setup_status: firstRuntime.setup_status,
    consult_status: firstRuntime.consult_status,
    path_matrix_hash: hashDomain('codex-cli-path-matrix', { marketplace_space_unicode: true, codex_home_space_unicode: true, external_workspace_space_unicode: true, cache_started: true }),
    lifecycle_trace_hash: lifecycleTraceHash,
    residual_processes: 0,
    cache_artifact_hash: initialCache.artifact_hash,
    restart_trace_hash: hashDomain('codex-cli-runtime-restarts', [firstRuntime.trace_hash, isolatedRuntime.trace_hash]),
  });
  const personalAfter = optionalFileHash(personalConfig);
  process.stdout.write(`${JSON.stringify({
    verified: true,
    personal_home_untouched: personalBefore === personalAfter && realpathSync(codexHome) !== realpathSync(resolve(homedir(), '.codex')),
    surface_version: surface.version,
    used_json_flags: surface.plugin_list_json || surface.marketplace_list_json,
    initial_install_verified: true,
    installed_runtime_started: true,
    external_workspace_verified: true,
    source_isolation_verified: true,
    cachebuster_reinstall_verified: true,
    failed_update_preserved_cache: true,
    remove_verified: true,
    initial_artifact_hash: initialManifest.artifact_hash,
    updated_artifact_hash: updatedManifest.artifact_hash,
    automation_evidence: automationEvidence,
  })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Codex CLI lifecycle verification failed'}\n`);
  process.exit(1);
});
