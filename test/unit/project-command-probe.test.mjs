import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  PROJECT_COMMAND_PROBE_LIMITS,
  probeProjectCommandPolicy,
} from '../../mcp/project-command-probe.mjs';

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), 'project-command-probe-'));
  mkdirSync(join(root, '.codex'), { recursive: true });
  return root;
}

function writePolicy(root, commands) {
  writeFileSync(
    join(root, '.codex', 'claude-tasks.json'),
    JSON.stringify({ schema_version: 1, commands }, null, 2),
  );
}

const nodeExecutable = basename(process.execPath);
const validNodeCommand = {
  argv: [nodeExecutable, '--version'],
  network: 'deny',
};

test('project probe validates policy and returns only fixed-PATH qualification IDs', () => {
  const root = makeProject();
  writePolicy(root, { 'node-probe': validNodeCommand });
  const result = probeProjectCommandPolicy(root);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'qualified');
  assert.match(result.policy_hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(result.commands.map((command) => command.command_id), ['node-probe']);
  assert.equal(result.commands[0].status, 'qualified');
  assert.match(result.commands[0].qualification_id, /^sha256:[0-9a-f]{64}$/);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /realpath|argv|--version/);
});

test('project probe reports unavailable executables without invoking argv', () => {
  const root = makeProject();
  const marker = join(root, 'should-not-exist');
  writePolicy(root, {
    available: { argv: [nodeExecutable, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] },
    missing: { argv: ['definitely-not-installed-project-command-9f4f'] },
  });
  const result = probeProjectCommandPolicy(root);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 'COMMAND_EXECUTABLE_UNAVAILABLE');
  assert.equal(result.policy_hash?.startsWith('sha256:'), true);
  assert.deepEqual(result.commands.map((command) => [command.command_id, command.status]), [
    ['available', 'qualified'],
    ['missing', 'unavailable'],
  ]);
  assert.equal(existsSync(marker), false, 'the probe must not execute policy argv');
});

test('missing and malformed policies fail closed with stable states', () => {
  const missing = probeProjectCommandPolicy(makeProject());
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.code, 'COMMAND_POLICY_MISSING');

  const malformedRoot = makeProject();
  writeFileSync(join(malformedRoot, '.codex', 'claude-tasks.json'), '{not-json');
  const malformed = probeProjectCommandPolicy(malformedRoot);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.status, 'rejected');
  assert.equal(malformed.code, 'PROJECT_COMMAND_POLICY_INVALID');

  const unknownFieldRoot = makeProject();
  writePolicy(unknownFieldRoot, { node: { ...validNodeCommand, unexpected: true } });
  const unknownField = probeProjectCommandPolicy(unknownFieldRoot);
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.status, 'rejected');
  assert.equal(unknownField.code, 'PROJECT_COMMAND_POLICY_INVALID');

  const unknownOption = probeProjectCommandPolicy(makeProject(), { network: 'deny' });
  assert.equal(unknownOption.ok, false);
  assert.equal(unknownOption.status, 'rejected');
  assert.equal(unknownOption.code, 'PROJECT_COMMAND_PROBE_OPTIONS_INVALID');
});

test('policy root and policy file symlinks/hardlinks are rejected', () => {
  const target = makeProject();
  writePolicy(target, { node: validNodeCommand });

  const rootLinkParent = mkdtempSync(join(tmpdir(), 'project-command-probe-root-link-'));
  const rootLink = join(rootLinkParent, 'link');
  symlinkSync(target, rootLink);
  const rootResult = probeProjectCommandPolicy(rootLink);
  assert.equal(rootResult.ok, false);
  assert.equal(rootResult.code, 'PROJECT_ROOT_INVALID');

  const symlinkProject = makeProject();
  symlinkSync(join(target, '.codex', 'claude-tasks.json'), join(symlinkProject, '.codex', 'claude-tasks.json'));
  const symlinkResult = probeProjectCommandPolicy(symlinkProject);
  assert.equal(symlinkResult.ok, false);
  assert.equal(symlinkResult.status, 'rejected');
  assert.equal(symlinkResult.code, 'PROJECT_COMMAND_POLICY_SYMLINK');

  const hardlinkProject = makeProject();
  linkSync(join(target, '.codex', 'claude-tasks.json'), join(hardlinkProject, '.codex', 'claude-tasks.json'));
  const hardlinkResult = probeProjectCommandPolicy(hardlinkProject);
  assert.equal(hardlinkResult.ok, false);
  assert.equal(hardlinkResult.code, 'PROJECT_COMMAND_POLICY_HARDLINK');
});

test('probe enforces bounded policy bytes and command count', () => {
  const largeRoot = makeProject();
  writeFileSync(join(largeRoot, '.codex', 'claude-tasks.json'), JSON.stringify({
    schema_version: 1,
    commands: { node: { argv: [nodeExecutable], description: 'x'.repeat(1024) } },
  }));
  const tooLarge = probeProjectCommandPolicy(largeRoot, { maxPolicyBytes: 32 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, 'PROJECT_COMMAND_POLICY_SIZE_LIMIT');

  const manyRoot = makeProject();
  const commands = Object.fromEntries(Array.from({ length: PROJECT_COMMAND_PROBE_LIMITS.maxCommands + 1 }, (_, index) => [
    `cmd-${String(index).padStart(2, '0')}`,
    validNodeCommand,
  ]));
  writePolicy(manyRoot, commands);
  const tooMany = probeProjectCommandPolicy(manyRoot);
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'PROJECT_COMMAND_POLICY_COMMAND_LIMIT');
});

test('probe output never includes policy bodies or project paths', () => {
  const root = makeProject();
  writePolicy(root, {
    'safe-command': {
      argv: [nodeExecutable, '--eval', 'console.log("private-source")'],
      cwd: 'src/private',
      writable_paths: ['build/**'],
    },
  });
  const result = probeProjectCommandPolicy(root);
  assert.equal(result.ok, true, JSON.stringify(result));
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /private-source|src\/private|build\/\*\*/);
  assert.doesNotMatch(serialized, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(readFileSync(join(root, '.codex', 'claude-tasks.json'), 'utf8').includes('private-source'), true);
});
