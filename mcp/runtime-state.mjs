/** Resolve mutable runtime state without ever placing it in installed plugin bytes. */

import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

/** @param {string} label @param {unknown} value */
function absolutePath(label, value) {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`${label} must be a non-empty absolute path`);
  }
  return resolve(value);
}

/**
 * Explicit CODEX_CC_REPORTS_ROOT is a compatibility boundary: callers that
 * provide it own a direct S0/S1/S2 report directory. All automatically chosen
 * roots use transactional generations below `<state_root>/qualification`.
 *
 * @param {{env?:Record<string,string|undefined>,home?:string}} [options]
 */
export function resolveRuntimeState({ env = process.env, home = homedir() } = {}) {
  if (env.CODEX_CC_REPORTS_ROOT !== undefined && env.CODEX_CC_REPORTS_ROOT !== '') {
    const qualificationRoot = absolutePath('CODEX_CC_REPORTS_ROOT', env.CODEX_CC_REPORTS_ROOT);
    return Object.freeze({
      source: 'explicit_reports_root',
      state_root: dirname(qualificationRoot),
      qualification_root: qualificationRoot,
      reports_mode: 'direct',
    });
  }

  const pluginData = env.PLUGIN_DATA;
  const claudePluginData = env.CLAUDE_PLUGIN_DATA;
  if (pluginData && claudePluginData && resolve(pluginData) !== resolve(claudePluginData)) {
    throw new Error('conflicting PLUGIN_DATA and CLAUDE_PLUGIN_DATA paths');
  }
  if (pluginData || claudePluginData) {
    const stateRoot = absolutePath('plugin data root', pluginData || claudePluginData);
    return Object.freeze({
      source: 'plugin_data',
      state_root: stateRoot,
      qualification_root: resolve(stateRoot, 'qualification'),
      reports_mode: 'generation',
    });
  }

  const codexHome = env.CODEX_HOME
    ? absolutePath('CODEX_HOME', env.CODEX_HOME)
    : resolve(absolutePath('home', home), '.codex');
  const stateRoot = resolve(codexHome, 'plugins', 'data', 'claude-delegator');
  return Object.freeze({
    source: env.CODEX_HOME ? 'codex_home' : 'home_fallback',
    state_root: stateRoot,
    qualification_root: resolve(stateRoot, 'qualification'),
    reports_mode: 'generation',
  });
}
