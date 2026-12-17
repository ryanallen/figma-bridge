import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, linkSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { encodeBinarySchema, parseSchema, ByteBuffer } from 'kiwi-schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readClipboardSpecs, readNativeSpecs, parseFigmaUrl } from '../src/modules/native-specs.js';
import { writeSpecOutput, summarizeSpecs } from '../src/modules/specs.js';
import { startSpecCapture } from '../src/modules/spec-capture.js';
import { makeClipboard, sampleMessage, guid, png, imageHash, schema, packClipboard } from './fixtures/native-clipboard.mjs';

const originalFetch = globalThis.fetch;
const url = 'https://www.figma.com/design/ExampleKey/Example?node-id=1-1';
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'figma-bridge-native-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('native reader reconstructs ordered hierarchy, nested instances, overrides, variables, and binary data offline', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Offline decode must not fetch'); });
  const specs = await readClipboardSpecs(makeClipboard(), { url });
  assert.equal(specs.source, 'figma-native-clipboard');
  assert.deepEqual(specs.selection, ['1:1']);
  assert.deepEqual(specs.tree[0].size, { x: 320, y: 200 });
  const [buy, save] = specs.tree[0].children;
  assert.equal(buy.id, '1:2');
  assert.equal(save.id, '1:3');
  assert.equal(buy.componentId, '10:1');
  assert.equal(buy.children[0].textData.characters, 'Buy');
  assert.equal(save.children[0].textData.characters, 'Save');
  assert.notEqual(buy.children[0].id, save.children[0].id);
  assert.equal(buy.children[1].componentId, '30:1');
  assert.equal(buy.children[1].children[0].visible, false);
  assert.deepEqual(buy.children[1].children[0].size, { x: 12, y: 12 });
  assert.equal(save.children[1].componentId, '20:1');
  assert.equal(specs.nodes['10:2'].textData.characters, 'Default');
  assert.equal(specs.nodes['1:1'].counter, '9007199254740993');
  assert.equal(specs.nodes['1:4'].fillPaints[0].image.hash, imageHash);
  assert.equal(specs.components[0].key, 'button-key');
  assert.equal(specs.variables[0].collectionId, '50:1');
  assert.equal(specs.variables[0].valuesByMode['50:3'].value.floatValue, 12);
  assert.equal(specs.variables[1].valuesByMode['50:2'].aliasId, '40:1');
  assert.deepEqual(specs.variableCollections[0].modes.map((mode) => mode.name), ['Light', 'Dark']);
  assert.deepEqual(specs.blobs[0].bytes, { encoding: 'base64', data: 'AQID' });
  assert.equal(specs.assets[imageHash].status, 'unavailable');
  assert.match(specs.warnings.join(' '), /Images were not downloaded/);
  assert.equal(summarizeSpecs(specs).status, 'complete');
});

test('component text and visibility properties apply to the expanded selection', async () => {
  const message = sampleMessage();
  message.nodeChanges.find((n) => n.guid.sessionID === 10 && n.guid.localID === 2).componentPropRefs = [
    { defID: guid(90, 2), componentPropNodeField: 'TEXT_DATA' },
    { defID: guid(90, 3), componentPropNodeField: 'VISIBLE' }
  ];
  const instance = message.nodeChanges.find((n) => n.guid.sessionID === 1 && n.guid.localID === 2);
  instance.symbolData.symbolOverrides = [];
  instance.componentPropAssignments.push(
    { defID: guid(90, 2), varValue: { value: { textDataValue: { characters: 'Assigned text' } } } },
    { defID: guid(90, 3), value: { boolValue: false } }
  );
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  const label = specs.tree[0].children[0].children[0];
  assert.equal(label.textData.characters, 'Assigned text');
  assert.equal(label.visible, false);
});

test('nested overrides accept source and published IDs at instance boundaries', async () => {
  const message = sampleMessage();
  const icon = message.nodeChanges.find((n) => n.guid.sessionID === 10 && n.guid.localID === 3);
  icon.publishID = guid(200, 0);
  const instance = message.nodeChanges.find((n) => n.guid.sessionID === 1 && n.guid.localID === 2);
  instance.symbolData.symbolOverrides[1].guidPath.guids[0] = icon.publishID;
  instance.derivedSymbolData[0].guidPath.guids[0] = icon.guid;
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  const shape = specs.tree[0].children[0].children[1].children[0];
  assert.equal(shape.visible, false);
  assert.deepEqual(shape.size, { x: 12, y: 12 });
  assert.equal(specs.overrideSummary.unresolved, 0);
});

test('missing swaps retain their requested identity without borrowing the base hierarchy', async () => {
  const message = sampleMessage();
  const instance = message.nodeChanges.find((n) => n.guid.sessionID === 1 && n.guid.localID === 2);
  instance.componentPropAssignments = [];
  instance.derivedSymbolData = [];
  instance.symbolData.symbolOverrides = [
    { guidPath: { guids: [guid(100, 3)] }, overriddenSymbolID: guid(99, 99) },
    { guidPath: { guids: [guid(100, 3), guid(200, 2)] }, visible: false },
    { guidPath: { guids: [guid(123, 45)] }, visible: false },
    { guidPath: { guids: [guid(100, 3), guid(123, 45)] }, visible: false }
  ];
  const originalIcon = message.nodeChanges.find((n) => n.guid.sessionID === 10 && n.guid.localID === 3);
  originalIcon.symbolData.symbolOverrides = [{ guidPath: { guids: [guid(200, 2)] }, name: 'Own override' }];
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  const icon = specs.tree[0].children[0].children[1];
  assert.equal(icon.componentId, '99:99');
  assert.equal(icon.componentStatus, 'unresolved');
  assert.equal(icon.baseComponentId, '20:1');
  assert.equal(icon.componentKey, undefined);
  assert.deepEqual(icon.children, []);
  assert.deepEqual(specs.unresolvedComponents, [{ instanceId: icon.id, sourceId: '10:3', componentId: '99:99', baseComponentId: '20:1' }]);
  // The same definition still expands normally for the other instance.
  assert.equal(specs.tree[0].children[1].children[1].children[0].name, 'Own override');
  assert.equal(specs.overrideSummary.unresolved, 4);
  assert.ok(specs.overrideDiagnostics.every((diagnostic) => diagnostic.status === 'unresolved'));
  assert.equal(specs.overrideDiagnostics.filter((diagnostic) => diagnostic.blockedByInstanceId === icon.id).length, 3);
  assert.deepEqual(specs.nodes['10:3'].symbolData, originalIcon.symbolData);
  assert.match(specs.warnings.join('\n'), /Unresolved component instances/);
  assert.equal(summarizeSpecs(specs).status, 'partial');
});

test('missing property-assigned swaps preserve GUID or library key instead of using the base', async () => {
  for (const reference of [{ guid: guid(99, 99) }, { assetRef: { key: 'missing-icon' } }, { assetRef: { key: 'swapped-icon' } }]) {
    const message = sampleMessage();
    const instance = message.nodeChanges.find((n) => n.guid.sessionID === 1 && n.guid.localID === 2);
    instance.componentPropAssignments[0].varValue.value.symbolIdValue = reference;
    const specs = await readClipboardSpecs(makeClipboard({ message }));
    const icon = specs.tree[0].children[0].children[1];
    if (reference.assetRef?.key === 'swapped-icon') {
      assert.equal(icon.componentId, '30:1');
      assert.equal(icon.children[0].name, 'Swapped shape');
      assert.deepEqual(specs.unresolvedComponents, []);
    } else {
      assert.equal(icon.componentId, reference.guid ? '99:99' : null);
      assert.equal(icon.componentKey, reference.assetRef?.key);
      assert.equal(icon.componentStatus, 'unresolved');
      assert.deepEqual(icon.children, []);
      assert.equal(specs.unresolvedComponents[0].componentKey, reference.assetRef?.key);
      assert.equal(specs.overrideSummary.unresolved, 2);
      assert.equal(summarizeSpecs(specs).unresolvedComponents, 1);
    }
  }
});

test('an unavailable base component preserves supplied children and their overrides', async () => {
  const message = sampleMessage();
  const instance = message.nodeChanges.find((n) => n.guid.sessionID === 1 && n.guid.localID === 3);
  instance.symbolData.symbolID = guid(99, 99);
  message.nodeChanges.push({ guid: guid(1, 5), parentIndex: { guid: instance.guid, position: 'a' },
    type: 'TEXT', name: 'Supplied label', overrideKey: guid(100, 2), textData: { characters: 'Default' } });
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  const saved = specs.tree[0].children[1];
  assert.equal(saved.componentStatus, 'unresolved');
  assert.equal(saved.componentId, '99:99');
  assert.equal(saved.children.length, 1);
  assert.equal(saved.children[0].sourceId, '1:5');
  assert.equal(saved.children[0].textData.characters, 'Save');
  assert.equal(specs.overrideSummary.unresolved, 0);
  assert.equal(summarizeSpecs(specs).status, 'partial');
});

test('inactive variant records stay separate from applied overrides on repeated instances', async () => {
  const message = sampleMessage();
  message.nodeChanges.push({ guid: guid(60, 1), type: 'FRAME', name: 'Icon variants', isStateGroup: true });
  for (const session of [20, 30]) message.nodeChanges.find((n) => n.guid.sessionID === session && n.guid.localID === 1).parentIndex = { guid: guid(60, 1), position: String(session) };
  const icon = message.nodeChanges.find((n) => n.guid.sessionID === 10 && n.guid.localID === 3);
  icon.symbolData.symbolOverrides = [{ guidPath: { guids: [guid(300, 2)] }, visible: false }];
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  const [buy, save] = specs.tree[0].children;
  assert.equal(buy.children[1].children[0].visible, false);
  assert.equal(save.children[1].children[0].visible, true);
  assert.equal(specs.overrideSummary.inactive, 1);
  assert.equal(specs.overrideSummary.unresolved, 0);
  assert.equal(specs.overrideDiagnostics[0].instanceId, save.children[1].id);
  assert.equal(specs.overrideDiagnostics[0].status, 'inactive');
  assert.equal(specs.overrideDiagnostics[0].inactiveTargetId, '30:2');
  assert.deepEqual(specs.nodes['10:3'].symbolData.symbolOverrides, icon.symbolData.symbolOverrides);
});

test('Zstd clipboard fixture decodes on the supported Node versions', async () => {
  const specs = await readNativeSpecs(fileURLToPath(new URL('./fixtures/native-zstd.html', import.meta.url)));
  assert.equal(specs.tree[0].children[0].children[0].textData.characters, 'Buy');
  assert.equal(specs.variables.length, 2);
});

test('rejects malformed payloads, unsafe schemas, oversized decompression, and wrong selections', async () => {
  for (const input of ['', '<svg></svg>', '{"text/plain":"hello"}', makeClipboard().slice(0, -80)]) {
    await assert.rejects(readClipboardSpecs(input), /Cannot decode Figma clipboard/);
  }
  await assert.rejects(readClipboardSpecs(makeClipboard(), { url: url.replace('1-1', '1-9') }), /does not match/);
  await assert.rejects(readClipboardSpecs(makeClipboard(), { url: url.replace('ExampleKey', 'OtherKey') }), /does not match/);
  const unsafe = structuredClone(schema);
  unsafe.definitions[0].fields[0].name = '__proto__';
  await assert.rejects(readClipboardSpecs(packClipboard(deflateRawSync(encodeBinarySchema(unsafe)), Buffer.from([1, 2, 3, 4]))), /Unsafe/);
  await assert.rejects(readClipboardSpecs(packClipboard(deflateRawSync(Buffer.alloc(4 * 1024 * 1024 + 1)), Buffer.from([1, 2, 3, 4]))), /Cannot decode/);
  const hugeZstd = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 255]);
  await assert.rejects(readClipboardSpecs(packClipboard(hugeZstd, Buffer.from([1, 2, 3, 4]))), /window exceeds/);
  for (const value of ['file:///etc/passwd', 'https://figma.com.attacker.test/design/ExampleKey', 'https://user:pass@figma.com/design/ExampleKey']) {
    assert.throws(() => parseFigmaUrl(value), /Expected/);
  }
  const cyclic = sampleMessage();
  cyclic.nodeChanges.find((n) => n.guid.sessionID === 10 && n.guid.localID === 3).symbolData.symbolID = guid(10, 1);
  await assert.rejects(readClipboardSpecs(makeClipboard({ message: cyclic })), /Cyclic/);
});

test('image downloads use Figma asset hosts, preserve existing files, and redact signed URLs', async (t) => {
  const dir = directory(t);
  const source = 'https://s3-alpha-sig.figma.com/img/example?Signature=secret';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, source);
    assert.equal(options.redirect, 'error');
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  });
  const input = makeClipboard({ metadata: { imageHashes: { [imageHash]: source } } });
  const specs = await readClipboardSpecs(input, { assetsDir: dir });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(readFileSync(specs.assets[imageHash].path), png);
  assert.equal(specs.assets[imageHash].status, 'saved');
  assert.ok(!JSON.stringify(specs).includes('Signature'));
  const cached = await readClipboardSpecs(input, { assetsDir: dir });
  assert.equal(cached.assets[imageHash].cached, true);
  assert.equal(fetch.mock.callCount(), 1);
  writeFileSync(specs.assets[imageHash].path, 'keep me');
  const collision = await readClipboardSpecs(input, { assetsDir: dir });
  assert.equal(collision.assets[imageHash].status, 'error');
  assert.equal(readFileSync(specs.assets[imageHash].path, 'utf8'), 'keep me');
  const blocked = await readClipboardSpecs(makeClipboard({ metadata: { imageHashes: { [imageHash]: 'http://127.0.0.1/private' } } }), { assetsDir: join(dir, 'blocked') });
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(blocked.assets[imageHash].error, /Unsupported/);
  fetch.mock.mockImplementation(async () => new Response('expired', { status: 403 }));
  const expired = await readClipboardSpecs(input, { assetsDir: join(dir, 'expired') });
  assert.match(expired.assets[imageHash].error, /HTTP 403.*Copy again/);
  assert.equal(expired.assets[imageHash].httpStatus, 403);
  assert.equal(expired.assets[imageHash].needsFreshCopy, true);
  fetch.mock.mockImplementation(async () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  const mismatch = await readClipboardSpecs(makeClipboard({ metadata: { imageHashes: { ['f'.repeat(40)]: source } } }), { assetsDir: join(dir, 'mismatch') });
  assert.match(mismatch.assets['f'.repeat(40)].error, /does not match.*hash/);
  assert.equal(existsSync(join(dir, 'mismatch')), false);
});

test('image references missing download links are reported and can reuse verified cached assets', async (t) => {
  const dir = directory(t);
  const request = t.mock.method(globalThis, 'fetch', () => { throw new Error('No URL was supplied'); });
  const missing = await readClipboardSpecs(makeClipboard(), { assetsDir: dir });
  assert.equal(missing.assets[imageHash].status, 'error');
  assert.equal(missing.assets[imageHash].needsFreshCopy, true);
  assert.match(missing.assets[imageHash].error, /did not include a download link/);
  assert.equal(summarizeSpecs(missing).status, 'partial');
  writeFileSync(join(dir, `${imageHash}.png`), png);
  const cached = await readClipboardSpecs(makeClipboard(), { assetsDir: dir });
  assert.equal(cached.assets[imageHash].status, 'saved');
  assert.equal(cached.assets[imageHash].cached, true);
  assert.equal(cached.assets[imageHash].needsFreshCopy, undefined);
  assert.equal(request.mock.callCount(), 0);
  const dependency = sampleMessage();
  dependency.nodeChanges.find((node) => node.name === 'Photo').parentIndex.guid = guid(0, 1);
  const unused = await readClipboardSpecs(makeClipboard({ message: dependency }));
  assert.equal(unused.assets[imageHash].status, 'unavailable');
});

test('failed image writes clean up partial files and allow a retry', async (t) => {
  const dir = directory(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  const input = makeClipboard({ metadata: { imageHashes: { [imageHash]: 'https://s3-alpha.figma.com/img/example' } } });
  const originalWrite = fs.writeFileSync;
  const write = t.mock.method(fs, 'writeFileSync', (descriptor, bytes) => {
    originalWrite(descriptor, bytes.subarray(0, 4));
    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  t.after(() => { write.mock.restore(); syncBuiltinESMExports(); });
  const failed = await readClipboardSpecs(input, { assetsDir: dir });
  assert.equal(failed.assets[imageHash].status, 'error');
  assert.match(failed.assets[imageHash].error, /No space/);
  assert.deepEqual(readdirSync(dir), []);
  write.mock.restore();
  syncBuiltinESMExports();
  const retry = await readClipboardSpecs(input, { assetsDir: dir });
  assert.equal(retry.assets[imageHash].status, 'saved');
  assert.deepEqual(readFileSync(retry.assets[imageHash].path), png);
});

test('native file CLI writes reusable JSON and cannot overwrite its input through an alias', async (t) => {
  const dir = directory(t), input = join(dir, 'clipboard.json'), output = join(dir, 'specs.json');
  writeFileSync(input, JSON.stringify({ 'text/html': makeClipboard() }));
  const cli = fileURLToPath(new URL('../src/core/index.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'read-specs', '--clipboard', input, '--out', output], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const specs = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(JSON.parse(result.stdout), { out: output, ...summarizeSpecs(specs) });
  const missing = sampleMessage();
  missing.nodeChanges = missing.nodeChanges.filter((node) => node.guid.sessionID !== 30);
  const missingFile = join(dir, 'missing.html');
  writeFileSync(missingFile, makeClipboard({ message: missing }));
  const partial = spawnSync(process.execPath, [cli, 'read-specs', '--clipboard', missingFile, '--out', output], { encoding: 'utf8' });
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).status, 'partial');
  assert.equal(JSON.parse(partial.stdout).unresolvedComponents, 1);
  assert.equal(JSON.parse(readFileSync(output)).tree[0].children[0].children[1].componentId, '30:1');
  const alias = join(dir, 'alias.json'); linkSync(input, alias);
  assert.throws(() => writeSpecOutput(specs, alias, input), /different file/);
  assert.equal(JSON.parse(readFileSync(input, 'utf8'))['text/html'], makeClipboard());
  const failed = spawnSync(process.execPath, [cli, 'read-specs', '--capture'], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /requires an output file/);
  assert.ok(readdirSync(dir).every((name) => !name.endsWith('.tmp')));
});

test('local receiver validates origin and selection, retries invalid pastes, saves once, and closes', async (t) => {
  const dir = directory(t), outFile = join(dir, 'specs.json');
  writeFileSync(outFile, 'previous output');
  const capture = await startSpecCapture({ url, outFile });
  t.after(capture.close);
  const origin = new URL(capture.captureUrl).origin;
  const page = await fetch(capture.captureUrl);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await page.text(), /Paste the copied Figma frame/);
  const post = (body, originHeader = origin) => fetch(capture.captureUrl, {
    method: 'POST', headers: { Origin: originHeader, 'Content-Type': 'text/plain' }, body
  });
  const hostile = await post(makeClipboard(), 'https://attacker.test');
  assert.equal(hostile.status, 403); await hostile.text();
  const wrong = await post(makeClipboard({ metadata: { fileKey: 'WrongFile' } }));
  assert.equal(wrong.status, 400); await wrong.text();
  assert.equal(readFileSync(outFile, 'utf8'), 'previous output');
  const valid = await post(makeClipboard());
  assert.equal(valid.status, 200);
  const result = await valid.json();
  assert.equal(result.out, outFile);
  assert.deepEqual(await capture.result, result);
  assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).selection[0], '1:1');
  capture.close();
  await assert.rejects(fetch(capture.captureUrl));
});

test('abandoned capture expires without creating output', async (t) => {
  const outFile = join(directory(t), 'specs.json');
  const capture = await startSpecCapture({ outFile, timeoutMs: 20 });
  await assert.rejects(capture.result, /expired/);
  assert.equal(existsSync(outFile), false);
});

test('a capture with a missing component saves a partial result and closes without a futile retry', async (t) => {
  const outFile = join(directory(t), 'specs.json');
  const message = sampleMessage();
  message.nodeChanges = message.nodeChanges.filter((node) => node.guid.sessionID !== 30);
  const capture = await startSpecCapture({ url, outFile });
  t.after(capture.close);
  const response = await fetch(capture.captureUrl, {
    method: 'POST', headers: { Origin: new URL(capture.captureUrl).origin, 'Content-Type': 'text/plain' }, body: makeClipboard({ message })
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'partial');
  assert.equal(result.unresolvedComponents, 1);
  assert.equal(result.failedImages, 0);
  assert.deepEqual(await capture.result, result);
  assert.equal(JSON.parse(readFileSync(outFile)).tree[0].children[0].children[1].componentStatus, 'unresolved');
  await assert.rejects(fetch(capture.captureUrl));
});

test('a capture with image HTTP 403 saves partial specs and accepts a fresh paste to finish', async (t) => {
  const dir = directory(t), outFile = join(dir, 'specs.json');
  const nativeFetch = globalThis.fetch;
  let imageAttempts = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).hostname === '127.0.0.1') return nativeFetch(url, options);
    imageAttempts++;
    return Promise.resolve(imageAttempts === 1 ? new Response('forbidden', { status: 403 }) : new Response(png, { headers: { 'content-type': 'image/png' } }));
  });
  const capture = await startSpecCapture({ url, outFile, assetsDir: join(dir, 'assets') });
  t.after(capture.close);
  let settled = false;
  capture.result.then(() => { settled = true; }, () => { settled = true; });
  const post = () => fetch(capture.captureUrl, {
    method: 'POST', headers: { Origin: new URL(capture.captureUrl).origin, 'Content-Type': 'text/plain' },
    body: makeClipboard({ metadata: { imageHashes: { [imageHash]: 'https://s3-alpha.figma.com/img/example' } } })
  });
  const partial = await (await post()).json();
  assert.equal(partial.status, 'partial');
  assert.equal(partial.failedImages, 1);
  assert.equal(settled, false);
  assert.equal(JSON.parse(readFileSync(outFile)).assets[imageHash].httpStatus, 403);
  assert.equal((await fetch(capture.captureUrl)).status, 200);
  const finished = await (await post()).json();
  assert.equal(finished.status, 'complete');
  assert.equal(finished.savedImages, 1);
  assert.deepEqual(await capture.result, finished);
  assert.deepEqual(readFileSync(JSON.parse(readFileSync(outFile)).assets[imageHash].path), png);
});

test('MCP exposes native file reads and a non-blocking capture without starting the plugin daemon', async (t) => {
  const dir = directory(t), clipboardFile = join(dir, 'clipboard.html'), outFile = join(dir, 'specs.json');
  const message = sampleMessage();
  message.nodeChanges = message.nodeChanges.filter((node) => node.guid.sessionID !== 30);
  writeFileSync(clipboardFile, makeClipboard({ message }));
  const preload = join(dir, 'offline.cjs');
  writeFileSync(preload, `
    require('node:os').homedir = () => ${JSON.stringify(dir)};
    require('node:child_process').spawn = () => { throw new Error('Native reads must not start a daemon'); };
    require('node:module').syncBuiltinESMExports();
    globalThis.fetch = () => { throw new Error('Native decode without assets must not fetch'); };
  `);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--require', preload, fileURLToPath(new URL('../src/mcp/server.js', import.meta.url))], stderr: 'pipe'
  });
  const client = new Client({ name: 'native-specs-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  for (const batch of [0, -1, 1.5]) {
    const invalid = await client.callTool({ name: 'figma_import_url', arguments: { url: 'https://example.invalid', batch } });
    assert.equal(invalid.isError, true);
    assert.doesNotMatch(invalid.content[0].text, /must not start a daemon/);
  }
  const read = await client.callTool({ name: 'figma_read_specs', arguments: { clipboardFile, outFile } });
  assert.ok(!read.isError, read.content[0].text);
  assert.equal(JSON.parse(read.content[0].text).components, 2);
  assert.equal(JSON.parse(read.content[0].text).status, 'partial');
  assert.equal(JSON.parse(read.content[0].text).unresolvedComponents, 1);
  assert.equal(JSON.parse(readFileSync(outFile)).variables.length, 2);
  const capture = await client.callTool({ name: 'figma_capture_specs', arguments: { url, outFile } });
  assert.ok(!capture.isError, capture.content[0].text);
  const pending = JSON.parse(capture.content[0].text);
  assert.equal(pending.status, 'waiting-for-paste');
  const response = await fetch(pending.captureUrl, {
    method: 'POST', headers: { Origin: new URL(pending.captureUrl).origin, 'Content-Type': 'text/plain' }, body: makeClipboard()
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).out, outFile);
  assert.equal(existsSync(join(dir, '.figma-bridge')), false);
});


test('empty component text properties remove default text', async () => {
  const message = sampleMessage();
  const label = message.nodeChanges.find(n => n.guid.sessionID === 10 && n.guid.localID === 2);
  label.componentPropRefs = [{ defID: guid(90, 2), componentPropNodeField: 'TEXT_DATA' }];
  const instance = message.nodeChanges.find(n => n.guid.sessionID === 1 && n.guid.localID === 3);
  instance.symbolData.symbolOverrides = [];
  instance.componentPropAssignments = [{ defID: guid(90, 2), value: { textValue: '' } }];
  const specs = await readClipboardSpecs(makeClipboard({ message }));
  assert.equal(specs.tree[0].children.find(n => n.id === '1:3').children[0].textData.characters, '');
});

test('malicious decoded collections cannot exhaust the calling process', async () => {
  const schema = parseSchema('message Empty {} message Message { Empty[] nodeChanges = 1; }');
  const header = new ByteBuffer(); header.writeVarUint(1); header.writeVarUint(10000000);
  const bytes = Buffer.concat([header.toUint8Array(), Buffer.alloc(10000001)]);
  const html = packClipboard(deflateRawSync(encodeBinarySchema(schema)), deflateRawSync(bytes));
  assert.ok(Buffer.byteLength(html) < 20000);
  // Parent heap overrides must not relax the decoder's separate memory limit.
  const input = join(tmpdir(), 'figma-bridge-budget-' + process.pid + '.html');
  writeFileSync(input, html);
  try {
    const script = `import { readNativeSpecs } from ${JSON.stringify(new URL('../src/modules/native-specs.js', import.meta.url).href)};
      try { await readNativeSpecs(process.argv[1]); process.exitCode = 1; }
      catch (error) { if (!/memory limit|timed out/.test(error.message)) throw error; console.log('rejected safely'); }`;
    const result = spawnSync(process.execPath, ['--max-old-space-size=2048', '--input-type=module', '-e', script, input], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /rejected safely/);
  } finally { rmSync(input, { force: true }); }
  assert.equal((await readClipboardSpecs(makeClipboard())).selection[0], '1:1');
});

test('cancelling manual capture aborts a download and prevents subsequent writes', async (t) => {
  const dir = directory(t), assetsDir = join(dir, 'assets'), outFile = join(dir, 'specs.json');
  let started;
  const downloading = new Promise(resolve => { started = resolve; });
  let aborted = false;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    if (!String(input).startsWith('https://s3-alpha')) return originalFetch(input, options);
    started();
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => { aborted = true; reject(options.signal.reason); }, { once: true });
    });
  });
  const capture = await startSpecCapture({ url, outFile, assetsDir });
  t.after(capture.close);
  const result = assert.rejects(capture.result, /cancelled/);
  const request = originalFetch(capture.captureUrl, {
    method: 'POST', headers: { Origin: new URL(capture.captureUrl).origin, 'Content-Type': 'text/plain' },
    body: makeClipboard({ metadata: { imageHashes: { [imageHash]: 'https://s3-alpha.figma.com/test.png' } } })
  }).catch(() => {});
  await downloading;
  capture.close();
  await result; await request;
  assert.equal(aborted, true);
  assert.equal(existsSync(outFile), false);
  assert.equal(existsSync(assetsDir), false);
});


test('cancellation stops an in-flight decoder process', async () => {
  const controller = new AbortController();
  const pending = readClipboardSpecs(makeClipboard(), { signal: controller.signal });
  controller.abort(new Error('decode cancelled by caller'));
  await assert.rejects(pending, /decode cancelled by caller/);
});
