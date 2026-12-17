import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeClipboard } from '../test/fixtures/native-clipboard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'figma-bridge-install-'));
const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
const run = (command, args, cwd = root) => {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 300000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
};
const npmRun = args => run(process.execPath, [process.env.npm_execpath, ...args]);
try {
  const packed = JSON.parse(npmRun(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary]))[0];
  const install = join(temporary, 'installed');
  npmRun(['install', '--prefer-offline', '--prefix', install, '--engine-strict', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename)]);
  const installed = join(install, 'node_modules', 'figma-bridge');
  assert.ok(existsSync(join(install, 'node_modules', '.bin', process.platform === 'win32' ? 'figma-bridge.cmd' : 'figma-bridge')));
  assert.match(run(process.execPath, [join(installed, 'src/core/index.js'), '--help']), /read-specs/);
  const clipboard = join(temporary, 'clipboard.html'), output = join(temporary, 'specs.json');
  writeFileSync(clipboard, makeClipboard());
  run(process.execPath, [join(installed, 'src/core/index.js'), 'read-specs', '--clipboard', clipboard, '--out', output]);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).tree[0].id, '1:1');
  // Discover tools from the installed tarball without starting a daemon or browser.
  const sdk = join(install, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client');
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')));
  const { StdioClientTransport } = await import(pathToFileURL(join(sdk, 'stdio.js')));
  const client = new Client({ name: 'package-smoke', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(installed, 'src/mcp/server.js')], env: { ...env, HOME: temporary, USERPROFILE: temporary }, stderr: 'pipe' }));
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'figma_read_specs'));
  } finally { await client.close(); }
  console.log(`Package smoke passed on ${process.version}: ${packed.files.length} files, ${packed.unpackedSize} unpacked bytes; CLI capture and MCP load.`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
