import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readSpecs } from '../src/modules/specs.js';

// Anonymized example of Figma's Copy as code → CSS (all layers) format.
const viewerCss = `/* Desktop */

position: relative;
width: 320px;
height: 200px;

background: #FFFFFF;


/* Label

Component description with multiple lines.
*/

/* Auto layout */
display: flex;
gap: 8px;

/* Typography/Body */
font-family: 'Example; Sans';
font-size: 16px;

/* Brand/Foreground */
color: #111111;


/* Inside auto layout */
flex: none;
order: 0;


/* Label */

display: none;
width: 24px;
height: 24px;
background: url("data:image/svg+xml;utf8,example");
`;
test('preserves viewer CSS labels, descriptions, style comments, and values without network calls', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'figma-bridge-css-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cssFile = join(directory, 'frame.css');
  writeFileSync(cssFile, '\uFEFF' + viewerCss.replace(/\n/g, '\r\n'));
  const request = t.mock.method(globalThis, 'fetch', () => { throw new Error('Offline reads must not fetch'); });
  const result = readSpecs(cssFile);
  assert.equal(result.source, 'figma-css-export');
  assert.deepEqual(result.layers.map(({ label }) => label), [
    'Desktop', 'Label\n\nComponent description with multiple lines.', 'Label'
  ]);
  assert.equal(result.layers[0].css, 'position: relative;\nwidth: 320px;\nheight: 200px;\n\nbackground: #FFFFFF;');
  assert.match(result.layers[1].css, /\/\* Typography\/Body \*\/\nfont-family: 'Example; Sans';/);
  assert.match(result.layers[1].css, /\/\* Brand\/Foreground \*\/\ncolor: #111111;/);
  assert.match(result.layers[1].css, /\/\* Inside auto layout \*\/\nflex: none;\norder: 0;/);
  assert.match(result.layers[2].css, /display: none;[\s\S]*data:image\/svg\+xml;utf8,example/);
  assert.match(result.limitations.join(' '), /no node IDs.*variable definitions/);
  assert.equal(request.mock.callCount(), 0);
});

test('rejects missing files and unrelated exports', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'figma-bridge-css-invalid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cssFile = join(directory, 'frame.css');
  assert.throws(() => readSpecs(cssFile), /ENOENT/);
  for (const data of ['', '<svg></svg>', 'body { color: red; }', '/* Only a comment */\n\n']) {
    writeFileSync(cssFile, data);
    assert.throws(() => readSpecs(cssFile), /CSS \(all layers\)/);
  }
});

test('CSS CLI and MCP stay offline and protect source CSS and saved output', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'figma-bridge-specs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const preload = join(directory, 'offline.cjs');
  const output = join(directory, 'nested', 'specs.json');
  writeFileSync(preload, `
    require('node:os').homedir = () => ${JSON.stringify(directory)};
    require('node:child_process').spawn = () => { throw new Error('Spec reads must not start a daemon'); };
    require('node:module').syncBuiltinESMExports();
    globalThis.fetch = () => { throw new Error('Spec reads must not use the network'); };
  `);
  const cssFile = join(directory, 'frame.css');
  writeFileSync(cssFile, viewerCss);
  const expected = readSpecs(cssFile);
  const cli = fileURLToPath(new URL('../src/core/index.js', import.meta.url));
  const args = ['--require', preload, cli, 'read-specs'];
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [...args, '--css', cssFile], { encoding: 'utf8' })), expected);
  execFileSync(process.execPath, [...args, '--css', cssFile, '--out', output]);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), expected);
  writeFileSync(output, 'old snapshot');
  execFileSync(process.execPath, [...args, '--css', cssFile, '--out', output]);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), expected);

  const badCss = join(directory, 'invalid.css');
  writeFileSync(badCss, 'not an export');
  const url = 'https://www.figma.com/design/ExampleKey/Example?node-id=12-345';
  for (const [input, error] of [
    [[], /Provide a Figma URL/],
    [['--css', cssFile, url], /CSS imports cannot/],
    [['--css', cssFile, '--capture'], /capture or a saved file/],
    [['--css', cssFile, '--clipboard', cssFile], /exactly one/],
    [['--css', badCss], /CSS \(all layers\)/]
  ]) {
    const failed = spawnSync(process.execPath, [...args, ...input, '--out', output], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, error);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), expected);
  }
  const alias = join(directory, 'alias.css');
  linkSync(cssFile, alias);
  for (const destination of [cssFile, alias]) {
    const failed = spawnSync(process.execPath, [...args, '--css', cssFile, '--out', destination], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /different file from the source CSS/);
    assert.equal(readFileSync(cssFile, 'utf8'), viewerCss);
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--require', preload, fileURLToPath(new URL('../src/mcp/server.js', import.meta.url))],
    stderr: 'pipe'
  });
  const client = new Client({ name: 'specs-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  const tool = tools.find((tool) => tool.name === 'figma_read_specs');
  assert.equal(tool.annotations.destructiveHint, false);
  assert.ok(tool.inputSchema.properties.cssFile);
  assert.ok(tool.inputSchema.properties.clipboardFile);
  const result = await client.callTool({ name: 'figma_read_specs', arguments: { cssFile } });
  assert.ok(!result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  const invalidResult = await client.callTool({ name: 'figma_read_specs', arguments: { url } });
  assert.equal(invalidResult.isError, true);
  assert.equal(existsSync(join(directory, '.figma-bridge')), false);
});
