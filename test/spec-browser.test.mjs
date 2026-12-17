import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import os, { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { createChrome } from './fixtures/spec-browser.cjs';
import { makeClipboard, sampleMessage, png, imageHash } from './fixtures/native-clipboard.mjs';
import { summarizeSpecs } from '../src/modules/specs.js';

const previousChrome = process.env.FIGMA_BRIDGE_CHROME;
process.env.FIGMA_BRIDGE_CHROME = process.execPath;
const { readBrowserSpecs } = await import('../src/modules/spec-browser.js');
if (previousChrome === undefined) delete process.env.FIGMA_BRIDGE_CHROME;
else process.env.FIGMA_BRIDGE_CHROME = previousChrome;
const url = 'https://www.figma.com/design/ExampleKey/Example?node-id=1-1&t=tracking';
const metadata = { imageHashes: { [imageHash]: 'https://s3-alpha.figma.com/img/example' } };

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'figma-bridge-browser-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockChrome(t, { scenario, html = makeClipboard({ metadata }) } = {}) {
  const dir = directory(t), events = [], launches = [];
  const home = t.mock.method(os, 'homedir', () => dir);
  const spawn = t.mock.method(childProcess, 'spawn', (binary, args, options) => {
    launches.push({ binary, args, options });
    return createChrome({ html, scenario, record: (event) => events.push(event) });
  });
  syncBuiltinESMExports();
  t.after(() => { home.mock.restore(); spawn.mock.restore(); syncBuiltinESMExports(); });
  return { dir, events, launches };
}

test('URL capture waits for login, opens Design mode, saves assets, and reuses its private profile', async (t) => {
  const { dir, events, launches } = mockChrome(t, { scenario: 'login', html: makeClipboard({
    metadata: { imageHashes: { [imageHash]: 'https://s3-alpha.figma.com/img/example' } }
  }) });
  t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
  const specs = await readBrowserSpecs({ url, assetsDir: join(dir, 'assets') });
  assert.deepEqual(specs.selection, ['1:1']);
  assert.equal(summarizeSpecs(specs).savedImages, 1);
  assert.equal(summarizeSpecs(specs).status, 'complete');
  const userDir = join(dir, '.figma-bridge', 'chrome-profile');
  assert.ok(launches[0].args.includes(`--user-data-dir=${userDir}`));
  assert.ok(launches[0].args.includes('--remote-debugging-pipe'));
  assert.ok(launches[0].args.every((arg) => !arg.startsWith('--remote-debugging-port')));
  if (process.platform !== 'win32') assert.equal(statSync(userDir).mode & 0o777, 0o700);
  const names = events.map((event) => event.event).filter(Boolean);
  assert.deepEqual(names.slice(0, 5), ['open-here', 'design', 'clear', 'focus', 'copy']);
  const navigations = events.filter((event) => event.method === 'Page.navigate');
  assert.equal(navigations.length, 2);
  assert.ok(navigations.every(({ params }) => params.url === 'https://www.figma.com/design/ExampleKey?node-id=1-1'));
  assert.equal(events.find((event) => event.method === 'Browser.grantPermissions').params.origin, 'https://www.figma.com');
  assert.equal(events.at(-1).method, 'Browser.close');
  writeFileSync(join(userDir, 'session-marker'), 'keep this profile');
  await readBrowserSpecs({ url });
  assert.deepEqual(launches[1].args, launches[0].args);
  assert.equal(readFileSync(join(userDir, 'session-marker'), 'utf8'), 'keep this profile');
});

test('capture retries a changing clipboard and preserves partial component diagnostics', async (t) => {
  const message = sampleMessage();
  message.nodeChanges = message.nodeChanges.filter((node) => node.guid.sessionID !== 30);
  const { events } = mockChrome(t, { scenario: 'race', html: makeClipboard({ message, metadata }) });
  const specs = await readBrowserSpecs({ url });
  assert.equal(summarizeSpecs(specs).status, 'partial');
  assert.equal(specs.unresolvedComponents[0].componentId, '30:1');
  assert.equal(events.filter((event) => event.event === 'copy').length, 1);
  assert.equal(events.filter((event) => event.event === 'read').length, 2);
  assert.equal(events.at(-1).method, 'Browser.close');
});

test('capture recopies when the viewer has not loaded image links yet', async (t) => {
  const { dir, events } = mockChrome(t, { scenario: 'loading-images' });
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  const specs = await readBrowserSpecs({ url, assetsDir: join(dir, 'assets') });
  assert.equal(events.filter((event) => event.event === 'copy').length, 2);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(summarizeSpecs(specs).status, 'complete');
  assert.equal(summarizeSpecs(specs).savedImages, 1);
});

test('capture cancellation also aborts an in-flight asset download', async (t) => {
  const { dir, events } = mockChrome(t);
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    controller.abort();
  }));
  await assert.rejects(readBrowserSpecs({ url, assetsDir: join(dir, 'assets'), signal: controller.signal }), /cancelled/);
  assert.equal(events.at(-1).method, 'Browser.close');
  assert.equal(existsSync(join(dir, 'assets')), false);
});

test('bad URLs and missing node IDs fail before launching Chrome', async (t) => {
  const { launches } = mockChrome(t);
  for (const value of ['http://www.figma.com/design/ExampleKey?node-id=1-1', 'https://example.com/design/ExampleKey', 'https://www.figma.com/design/ExampleKey']) {
    await assert.rejects(readBrowserSpecs({ url: value }), /Expected|node-id/);
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readBrowserSpecs({ url, signal: controller.signal }), /abort/i);
  assert.equal(launches.length, 0);
});

test('wrong selections, denied access, permission errors, and oversized copies close only the launched browser', async (t) => {
  for (const [scenario, error] of [
    ['wrong-selection', /selection does not match/], ['denied', /cannot view the file/],
    ['permission-error', /Clipboard permission unavailable/], ['oversize', /Clipboard exceeds/],
    ['closed', /Chrome closed/]
  ]) {
    await t.test(scenario, async (t) => {
      const { events, launches } = mockChrome(t, { scenario });
      await assert.rejects(readBrowserSpecs({ url }), error);
      assert.equal(launches.length, 1);
      if (scenario !== 'closed') assert.equal(events.at(-1).method, 'Browser.close');
      if (['wrong-selection', 'denied'].includes(scenario)) assert.ok(!events.some((event) => event.event === 'copy'));
    });
  }
  await t.test('wrong clipboard payload', async (t) => {
    const { events } = mockChrome(t);
    await assert.rejects(readBrowserSpecs({ url: url.replace('ExampleKey', 'AnotherKey') }), /Copied selection does not match/);
    assert.equal(events.at(-1).method, 'Browser.close');
  });
});

test('a blocked copy cannot return the old clipboard; timeouts and cancellation clean up', async (t) => {
  for (const scenario of ['blocked-copy', 'waiting', 'unresponsive']) {
    await t.test(scenario, async (t) => {
      const { events } = mockChrome(t, { scenario });
      await assert.rejects(readBrowserSpecs({ url, timeoutMs: 50 }), /timed out/);
      assert.equal(events.at(-1).method, 'Browser.close');
      if (scenario === 'blocked-copy') assert.equal(events.find((event) => event.event === 'clear').value, '');
    });
  }
  await t.test('cancel during sign-in', async (t) => {
    const { events } = mockChrome(t, { scenario: 'waiting' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30);
    try { await assert.rejects(readBrowserSpecs({ url, signal: controller.signal }), /cancelled/); }
    finally { clearTimeout(timer); }
    assert.equal(events.at(-1).method, 'Browser.close');
  });
});

test('CLI URL-only capture saves JSON; saved inputs and --capture keep their existing paths', (t) => {
  const dir = directory(t), clipboard = join(dir, 'clipboard.html'), out = join(dir, 'specs.json');
  const eventsFile = join(dir, 'events.jsonl'), preload = join(dir, 'browser.cjs');
  writeFileSync(clipboard, makeClipboard({ metadata }));
  const fixture = fileURLToPath(new URL('./fixtures/spec-browser.cjs', import.meta.url));
  writeFileSync(preload, `
    const fs = require('node:fs');
    const { createChrome } = require(${JSON.stringify(fixture)});
    require('node:os').homedir = () => ${JSON.stringify(dir)};
    process.env.FIGMA_BRIDGE_CHROME = process.execPath;
    require('node:child_process').spawn = (binary, args) => {
      if (!args.includes('--remote-debugging-pipe')) throw new Error('Spec capture must not start a daemon');
      return createChrome({html:fs.readFileSync(${JSON.stringify(clipboard)}, 'utf8'),
        record: event => fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(event) + '\\n')});
    };
    require('node:module').syncBuiltinESMExports();
    globalThis.fetch = () => { throw new Error('No API calls or implicit asset downloads'); };
  `);
  const cli = fileURLToPath(new URL('../src/core/index.js', import.meta.url));
  const args = ['--require', preload, cli, 'read-specs'];
  const summary = JSON.parse(execFileSync(process.execPath, [...args, url, '--out', out], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(summary.status, 'complete');
  assert.deepEqual(summary.selection, ['1:1']);
  assert.equal(JSON.parse(readFileSync(out)).source, 'figma-native-clipboard');
  const events = readFileSync(eventsFile, 'utf8');
  assert.match(events, /"event":"copy"/);
  assert.match(events, /Browser.close/);
  execFileSync(process.execPath, [...args, url, '--clipboard', clipboard, '--out', out]);
  assert.equal(readFileSync(eventsFile, 'utf8'), events);
  for (const [extra, error] of [
    [[url, '--capture'], /requires an output file/],
    [[url, '--capture', '--clipboard', clipboard], /not both/],
    [[url, '--css', 'unused.css'], /CSS imports cannot/],
    [[url, '--css', 'unused.css', '--clipboard', clipboard], /exactly one/]
  ]) {
    const failure = spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8' });
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, error);
  }
  assert.equal(readFileSync(eventsFile, 'utf8'), events);
  assert.ok(existsSync(out));
});
