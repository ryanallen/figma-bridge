// The daemon sends each command to the Figma file the owner is in: the visible
// plugin with the latest activity, or the file a caller names.
import { once } from 'node:events';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 3499;
const TOKEN = 'a'.repeat(64);
const home = mkdtempSync(join(tmpdir(), 'figma-bridge-'));
let daemon;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (path, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Daemon-Token': TOKEN, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return r.json();
};

/** A stand-in plugin that answers every eval with its own file name. */
function fakePlugin(file, visible = true, respond = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/plugin`, ['figma-bridge', TOKEN], { origin: 'null' });
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (respond && m.action === 'eval') ws.send(JSON.stringify({ type: 'result', id: m.id, result: file }));
  });
  ws.context = (patch) => ws.send(JSON.stringify({ type: 'context', file, page: 'Page 1', ...patch }));
  return new Promise((r) => ws.on('open', () => { ws.send(JSON.stringify({ type: 'hello' })); ws.context({ visible, active: true }); r(ws); }));
}

before(async () => {
  mkdirSync(join(home, '.figma-bridge'));
  writeFileSync(join(home, '.figma-bridge', '.daemon-token'), TOKEN);
  daemon = spawn(process.execPath, [join(here, '..', 'src', 'core', 'daemon.js')], {
    env: { ...process.env, HOME: home, USERPROFILE: home, FIGMA_BRIDGE_PORT: String(PORT) }, windowsHide: true, stdio: 'ignore',
  });
  for (let i = 0; i < 40; i++) { try { await call('/health'); return; } catch { await sleep(100); } }
  throw new Error('daemon did not start');
});

after(() => daemon.kill());

test('commands follow the file most recently brought into focus', async () => {
  const a = await fakePlugin('Tests');
  await sleep(20);
  const b = await fakePlugin('Exact match TLD Picker');
  await sleep(50);
  assert.equal((await call('/exec', { action: 'eval', code: 'x' })).result, 'Exact match TLD Picker');

  a.context({ visible: true, active: true });
  b.context({ visible: false, active: false });
  await sleep(50);
  assert.equal((await call('/exec', { action: 'eval', code: 'x' })).result, 'Tests');
  assert.equal((await call('/health')).file, 'Tests');

  a.close(); b.close(); await sleep(50);
});

test('a named file wins over focus, and a missing one is an error', async () => {
  const a = await fakePlugin('Tests');
  const b = await fakePlugin('Exact match TLD Picker');
  await sleep(50);
  assert.equal((await call('/exec', { action: 'eval', code: 'x', file: 'Tests' })).result, 'Tests');
  assert.match((await call('/exec', { action: 'eval', code: 'x', file: 'Nope' })).error, /not running in “Nope”/);

  b.close(); await sleep(50);
  assert.equal((await call('/exec', { action: 'eval', code: 'x' })).result, 'Tests');
  assert.equal((await call('/health')).files.length, 1);
  a.close(); await sleep(50);
});


test('plugin upgrades require the token, allowed origin, and local Host', async () => {
  for (const options of [
    { protocols: [] },
    { protocols: ['figma-bridge', 'b'.repeat(64)] },
    { origin: 'https://untrusted.invalid' },
    { headers: { Host: 'rebind.invalid' } }
  ]) {
    const { protocols = ['figma-bridge', TOKEN], ...headers } = options;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/plugin`, protocols, { origin: 'null', ...headers });
    await assert.rejects(once(ws, 'open'), /403/);
  }
  assert.equal((await call('/health')).plugin, false);
});

test('a paired socket cannot answer requests assigned to another socket', async (t) => {
  const real = await fakePlugin('Real', true, false);
  const other = await fakePlugin('Other');
  t.after(() => { real.close(); other.close(); });
  const incoming = once(real, 'message');
  let settled = false;
  const response = call('/exec', { action: 'eval', code: 'x', file: 'Real' }).then(value => { settled = true; return value; });
  const message = JSON.parse((await incoming)[0]);
  other.send(JSON.stringify({ type: 'result', id: message.id, result: 'forged' }));
  await sleep(50);
  assert.equal(settled, false);
  real.send(JSON.stringify({ type: 'result', id: message.id, result: 'authentic' }));
  assert.equal((await response).result, 'authentic');
});
