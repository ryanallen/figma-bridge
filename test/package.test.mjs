import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('npm package excludes captures, credentials, tests, and setup-app assets', t => {
  const directory = mkdtempSync(join(tmpdir(), 'figma-bridge-pack-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const path of ['package.json', 'src', 'plugin', 'scripts', 'README.md', 'LICENSE']) {
    cpSync(join(root, path), join(directory, path), { recursive: true });
  }
  for (const path of ['.env', 'specs.json', 'src/private.env', 'plugin/capture.json', 'scripts/private.json', 'CLAUDE.md']) {
    writeFileSync(join(directory, path), 'synthetic private data');
  }
  for (const path of ['assets', 'test', 'Setup figma-bridge.app']) {
    mkdirSync(join(directory, path)); writeFileSync(join(directory, path, 'private.png'), 'synthetic');
  }
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: directory, encoding: 'utf8', timeout: 30000
  });
  assert.equal(result.status, 0, result.stderr);
  const files = JSON.parse(result.stdout)[0].files.map(file => file.path);
  for (const path of files) assert.match(path, /^(src\/.+\.js|plugin\/(code\.js|ui\.html|manifest\.json)|scripts\/(setup\.sh|register-codex\.mjs|install-launchagent\.sh)|package\.json|README\.md|LICENSE)$/);
  for (const path of ['src/core/index.js', 'src/core/lifecycle.js', 'src/mcp/server.js', 'src/modules/native-payload.js', 'plugin/ui.html']) assert.ok(files.includes(path), path);
});
