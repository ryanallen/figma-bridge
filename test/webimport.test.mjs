import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import vm from 'node:vm';
import { extractDom, importWeb, BUILDER_SRC } from '../src/modules/webimport.js';

function chrome(t, scenario = 'ready') {
  const record = { profiles: [], killed: 0 };
  t.mock.method(childProcess, 'spawn', (_binary, args) => {
    const port = Number(args.find(a => a.startsWith('--remote-debugging-port=')).split('=')[1]);
    record.profiles.push(args.find(a => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length));
    const proc = new EventEmitter();
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}` }));
    });
    const sockets = new WebSocketServer({ server });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const socket of sockets.clients) socket.terminate();
      server.close(); server.closeAllConnections();
      proc.emit('exit', 0);
    };
    proc.kill = () => { record.killed++; close(); };
    t.after(close);
    sockets.on('connection', socket => socket.on('message', raw => {
      const request = JSON.parse(raw);
      if (scenario === 'disconnect') { close(); return; }
      if (scenario === 'stall') return;
      if (scenario === 'invalid') { socket.send('{'); return; }
      let result = {};
      if (request.method === 'Target.createTarget') result = { targetId: 'page' };
      if (request.method === 'Target.attachToTarget') result = { sessionId: 'session' };
      if (request.method === 'Runtime.evaluate') {
        const value = request.params.expression.startsWith('document.fonts') ? true : JSON.stringify({ w: 320, h: 200, children: [] });
        result = { result: { value } };
      }
      socket.send(JSON.stringify({ id: request.id, result }));
      if (request.method === 'Page.navigate') socket.send(JSON.stringify({ method: 'Page.loadEventFired' }));
    }));
    server.listen(port, '127.0.0.1');
    return proc;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return record;
}

test('browser extraction rejects disconnects and malformed responses and removes profiles', async t => {
  for (const scenario of ['disconnect', 'invalid']) await t.test(scenario, async t => {
    const record = chrome(t, scenario);
    await assert.rejects(extractDom({ url: 'https://example.invalid', chromePath: 'fake-chrome', settleMs: 0 }), /disconnected|Invalid Chrome response/);
    for (const path of record.profiles) assert.equal(existsSync(path), false);
  });
});

test('a browser that stays connected without answering has a bounded command timeout', async t => {
  const record = chrome(t, 'stall');
  await assert.rejects(extractDom({ url: 'https://example.invalid', chromePath: 'fake-chrome' }), /timed out during Target.createTarget/);
  assert.equal(record.killed, 1);
  for (const path of record.profiles) assert.equal(existsSync(path), false);
});

test('import accepts literal font names and drains a valid image batch', async t => {
  const record = chrome(t);
  const context = vm.createContext({ figma: {} });
  const font = 'Inter"; figma.injected = true; // $&';
  const run = async code => {
    if (code.startsWith('await globalThis.__cd.build(')) {
      context.__cd._imgTasks = [{ id: 'image', url: 'https://example.invalid/image' }];
      context.figma.getNodeByIdAsync = async () => null;
      context.__cd.finalize = async () => ({ id: 'frame' });
      return { rootId: 'frame', images: 1, w: 320, h: 200 };
    }
    return vm.runInContext(`(async () => { return ${code}; })()`, context);
  };
  // Statements in installation/storage snippets need their ordinary completion value.
  const evaluate = code => code.startsWith('await ') ? run(code) : vm.runInContext(code, context);
  const result = await importWeb({ run: evaluate, url: 'https://example.invalid', chromePath: 'fake-chrome', font, batch: 1 });
  assert.equal(result.id, 'frame');
  assert.equal(context.figma.injected, undefined);
  assert.equal(context.__cd._imgTasks.length, 0);
  for (const path of record.profiles) assert.equal(existsSync(path), false);
});

test('invalid batch sizes fail before launching Chrome or writing to Figma', async () => {
  for (const batch of [0, -1, 1.5, NaN, Infinity, '4', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(importWeb({ batch, chromePath: '/missing', run() { assert.fail('must not run'); } }), /positive integer/);
  }
  const context = vm.createContext({});
  vm.runInContext(BUILDER_SRC.replace('__FONT__', '"Inter"'), context);
  context.__cd._imgTasks = [{}];
  await assert.rejects(context.__cd.loadImages(0), /positive integer/);
  assert.equal(context.__cd._imgTasks.length, 1);
});
