import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, symlinkSync, linkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportNodeTree } from '../src/modules/webexport.js';
import { png } from './fixtures/native-clipboard.mjs';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'figma-bridge-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const assetsDir = join(root, 'assets');
  mkdirSync(assetsDir);
  return { root, assetsDir };
}

function exporter(id) {
  return async code => {
    if (code.includes('.exportTree(')) return { tree: { name: 'Frame' }, images: 1 };
    if (code.includes('.nextImage(')) return { id, data: png.toString('base64'), remaining: 0 };
    return 'ok';
  };
}

test('plugin exports write PNGs beneath the caller-selected directory with safe basenames', async t => {
  const { assetsDir } = directory(t);
  const ids = ['1:2', '../../outside', '..\\..\\outside', '/tmp/outside', 'C:\\temp\\outside', '%2e%2e%2foutside'];
  for (const [index, id] of ids.entries()) {
    const output = join(assetsDir, String(index));
    const result = await exportNodeTree({ run: exporter(id), nodeId: '1:1', assetsDir: output });
    const file = result.assets[id];
    assert.match(file, /^[a-zA-Z0-9_-]+\.png$/);
    assert.deepEqual(readdirSync(output), [file]);
    assert.deepEqual(readFileSync(join(output, file)), png);
    assert.deepEqual(result.tree, { name: 'Frame' });
  }
});

test('plugin exports preserve existing assets and outside targets of links', async t => {
  const { root, assetsDir } = directory(t);
  for (const kind of ['file', 'symlink', 'hardlink', 'dangling']) {
    const output = join(assetsDir, kind);
    mkdirSync(output);
    const file = join(output, '2_3.png');
    const target = join(root, kind + '.txt');
    if (kind !== 'dangling') writeFileSync(target, 'keep original');
    if (kind === 'file') writeFileSync(file, 'keep original');
    else if (kind === 'hardlink') linkSync(target, file);
    else symlinkSync(target, file);
    await assert.rejects(
      exportNodeTree({ run: exporter('2:3'), nodeId: '1:1', assetsDir: output }),
      { code: 'EEXIST' },
    );
    if (kind === 'dangling') assert.equal(existsSync(target), false);
    else {
      assert.equal(readFileSync(target, 'utf8'), 'keep original');
      assert.equal(readFileSync(file, 'utf8'), 'keep original');
    }
  }
});
