import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../src/core/index.js', import.meta.url));
const server = fileURLToPath(new URL('../src/mcp/server.js', import.meta.url));

test('CLI and MCP share authenticated lifecycle without trusting stale PIDs or rotating tokens', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'figma-bridge-lifecycle-'));
  const listener = createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const env = { ...process.env, HOME: home, USERPROFILE: home, FIGMA_BRIDGE_PORT: String(port) };
  const config = join(home, '.figma-bridge'); mkdirSync(config);
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  await once(dummy, 'spawn');
  writeFileSync(join(config, '.daemon.pid'), String(dummy.pid));
  const command = (...args) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [cli, ...args], { env });
    let stdout = '', stderr = '';
    proc.stdout.on('data', data => { stdout += data; }); proc.stderr.on('data', data => { stderr += data; });
    proc.on('error', reject); proc.on('exit', code => resolve({ code, stdout, stderr }));
  });
  const endpoint = `http://127.0.0.1:${port}`;
  t.after(async () => {
    try {
      await fetch(endpoint + '/shutdown', { method: 'POST', headers: { 'X-Daemon-Token': readFileSync(join(config, '.daemon-token'), 'utf8') }, signal: AbortSignal.timeout(2000) });
    } catch {}
    dummy.kill();
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal((await command('daemon', 'stop')).code, 0);
  assert.equal(dummy.exitCode, null); assert.equal(dummy.signalCode, null);
  const starts = await Promise.all([command('daemon', 'start'), command('daemon', 'start')]);
  for (const result of starts) assert.equal(result.code, 0, result.stderr);
  const token = readFileSync(join(config, '.daemon-token'), 'utf8');
  assert.match(token, /^[a-f0-9]{64}$/);
  const health = () => fetch(endpoint + '/health', { headers: { 'X-Daemon-Token': token } }).then(r => r.json());
  assert.equal((await health()).mode, 'safe');
  assert.equal((await fetch(endpoint + '/shutdown', { method: 'POST' })).status, 403);
  const mcp = new Client({ name: 'lifecycle-test', version: '1' });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: 'pipe' }));
  try {
    const result = await mcp.callTool({ name: 'figma_eval', arguments: { code: '1' } });
    assert.match(JSON.stringify(result), /Plugin not connected/);
  } finally { await mcp.close(); }
  assert.equal(readFileSync(join(config, '.daemon-token'), 'utf8'), token);
  assert.equal((await command('daemon', 'restart')).code, 0);
  assert.equal(readFileSync(join(config, '.daemon-token'), 'utf8'), token);
  assert.equal((await health()).mode, 'safe');
  assert.equal((await command('daemon', 'stop')).code, 0);
  assert.equal(dummy.exitCode, null); assert.equal(dummy.signalCode, null);
});
