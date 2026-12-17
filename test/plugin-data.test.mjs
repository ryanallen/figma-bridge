import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { FigJamCommands } from '../src/modules/figjam.js';
import FigmaBridgeClient from '../src/core/client.js';

const execute = (code, context) => vm.runInNewContext(`(async () => { ${code} })()`, context);
const content = 'Use `code`, "quotes", \'apostrophes\', $& and ${figma.injected = true}\nnext line';

test('FigJam text, names, IDs, and shape arguments remain data', async () => {
  const makeNode = () => ({ id: '1:1', type: 'STICKY', text: {}, resize(w, h) { this.width = w; this.height = h; }, appendChild() {} });
  const ids = [];
  const figma = {
    createSticky: makeNode, createSection: makeNode, createConnector: makeNode, createPolygon: makeNode,
    loadFontAsync: async () => {}, getNodeById: id => { ids.push(id); return { id, name: id }; },
    currentPage: { appendChild() {}, selection: [] }
  };
  const sticky = await execute(FigJamCommands.createSticky(content), { figma });
  assert.equal(sticky.text, content);
  const section = await execute(FigJamCommands.groupStickiesInSection(content), { figma });
  assert.equal(section.name, content);
  await execute(FigJamCommands.createConnector(content, content), { figma });
  assert.deepEqual(ids, [content, content]);
  await assert.rejects(execute(FigJamCommands.createShape(content), { figma }), /Invalid shape type/);
  await execute(FigJamCommands.createShape('polygon', { pointCount: '5; figma.injected = true' }), { figma });
  assert.equal(figma.injected, undefined);
});

test('plugin Base64 preserves exact bytes for every padding remainder', () => {
  const context = vm.createContext({
    figma: { showUI() {}, ui: {}, on() {} }, __html__: '', console: { log() {} }
  });
  vm.runInContext(readFileSync(new URL('../plugin/code.js', import.meta.url), 'utf8'), context);
  for (const bytes of [Buffer.alloc(0), Buffer.from('f'), Buffer.from('fo'), Buffer.from('foo'), Buffer.from('<svg />'), Buffer.from([0, 255, 128, 1])]) {
    const actual = vm.runInContext(`btoa(${JSON.stringify(bytes.toString('latin1'))})`, context);
    assert.equal(actual, bytes.toString('base64'));
    assert.deepEqual(Buffer.from(actual, 'base64'), bytes);
  }
});

test('export IDs are serialized and invalid format/scale fail before execution', async () => {
  const client = new FigmaBridgeClient();
  const ids = [];
  const figma = { getNodeByIdAsync: async id => { ids.push(id); return null; } };
  client.eval = code => execute(code, { figma });
  await assert.rejects(client.exportNode({ nodeId: content }), /No selection/);
  assert.deepEqual(ids, [content]);
  assert.equal(figma.injected, undefined);
  await assert.rejects(client.exportNode({ format: content }), /format/);
  await assert.rejects(client.exportNode({ scale: content }), /scale/);
  assert.equal(ids.length, 1);
});

test('plugin UI pairs once, authenticates reconnects, and ignores foreign window messages', () => {
  const elements = new Map(), posts = [], sockets = [];
  const parent = { postMessage: message => posts.push(message.pluginMessage) };
  const document = {
    visibilityState: 'visible', addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', addEventListener(event, callback) { this[event] = callback; } });
      return elements.get(id);
    }
  };
  class Socket {
    static OPEN = 1;
    constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; sockets.push(this); }
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const window = { addEventListener() {} };
  const context = { window, document, parent, WebSocket: Socket, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} };
  const html = readFileSync(new URL('../plugin/ui.html', import.meta.url), 'utf8');
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  assert.equal(posts[0].type, 'pairing:get');
  const token = 'a'.repeat(64);
  window.onmessage({ source: {}, data: { pluginMessage: { type: 'pairing', token } } });
  assert.equal(sockets.length, 0);
  window.onmessage({ source: parent, data: { pluginMessage: { type: 'pairing', token } } });
  assert.deepEqual(Array.from(sockets[0].protocols), ['figma-bridge', token]);
  sockets[0].readyState = 1; sockets[0].onopen();
  assert.ok(posts.some(message => message.type === 'pairing:save' && message.token === token));
  assert.equal(document.getElementById('token').value, '');
});
