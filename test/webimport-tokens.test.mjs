// An imported frame uses the Figma file's tokens: each color is bound to the color variable with
// the same value (an intent beats a primitive), each text gets the text style with the same family,
// weight and size, and every value with no token comes back as a gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILDER_SRC } from '../src/modules/webimport.js';

function fakeFigma() {
  const page = { children: [], appendChild(n) { this.children.push(n); }, selection: [] };
  const collections = [
    { id: 'c-prim', name: 'Primitives', defaultModeId: 'm' },
    { id: 'c-int', name: 'Intents', defaultModeId: 'm' },
  ];
  const vars = [
    { id: 'v-grey80', name: 'colors/greys/80', variableCollectionId: 'c-prim', valuesByMode: { m: { r: 17 / 255, g: 17 / 255, b: 17 / 255, a: 1 } } },
    { id: 'v-fg', name: 'colors/greys/ux-box-foregroundColor', variableCollectionId: 'c-int', valuesByMode: { m: { type: 'VARIABLE_ALIAS', id: 'v-grey80' } } },
    { id: 'v-white', name: 'colors/greys/0', variableCollectionId: 'c-prim', valuesByMode: { m: { r: 1, g: 1, b: 1, a: 1 } } },
  ];
  const styles = [{ id: 's-title', name: 'ms1/700', fontName: { family: 'GD Sherpa', style: 'Bold' }, fontSize: 20 }];
  const node = (type) => ({
    type, id: type + Math.random(), children: [], fills: [], strokes: [], effects: [], width: 10, height: 10,
    appendChild(c) { this.children.push(c); }, resize(w, h) { this.width = w; this.height = h; },
    async setTextStyleIdAsync(id) { this.textStyleId = id; },
  });
  return {
    page,
    figma: {
      currentPage: page,
      viewport: { scrollAndZoomIntoView() {} },
      listAvailableFontsAsync: async () => [{ fontName: { family: 'GD Sherpa', style: 'Bold' } }, { fontName: { family: 'Inter', style: 'Regular' } }],
      loadFontAsync: async () => {},
      createFrame: () => node('FRAME'),
      createText: () => node('TEXT'),
      getLocalTextStylesAsync: async () => styles,
      variables: {
        getLocalVariableCollectionsAsync: async () => collections,
        getLocalVariablesAsync: async () => vars,
        getVariableByIdAsync: async (id) => vars.find((v) => v.id === id),
        setBoundVariableForPaint: (paint, field, v) => ({ ...paint, boundVariables: { [field]: { type: 'VARIABLE_ALIAS', id: v.id } } }),
      },
    },
  };
}

test('binds colors to variables, text to styles, and reports gaps', async () => {
  const { figma, page } = fakeFigma();
  globalThis.figma = figma;
  new Function(BUILDER_SRC.replace('__FONT__', () => JSON.stringify('Inter')))();
  globalThis.__cdTree = {
    x: 0, y: 0, w: 200, h: 100, s: { bg: 'rgb(255, 255, 255)' },
    children: [
      { x: 0, y: 0, w: 100, h: 24, text: 'Title', s: { font: 'gdsherpa', weight: '700', size: 20, color: 'rgb(17, 17, 17)' } },
      { x: 0, y: 30, w: 100, h: 24, text: 'Stray', s: { font: 'gdsherpa', weight: '700', size: 13, color: 'rgb(255, 237, 150)' } },
    ],
  };
  const built = await globalThis.__cd.build({ name: 'T' });
  const root = page.children[0];
  const [title, stray] = root.children;

  assert.equal(root.fills[0].boundVariables.color.id, 'v-white');
  assert.equal(title.fills[0].boundVariables.color.id, 'v-fg', 'an intent wins over the primitive with the same value');
  assert.equal(title.textStyleId, 's-title');
  assert.equal(stray.fills[0].boundVariables, undefined);
  assert.equal(stray.textStyleId, undefined);
  assert.deepEqual(built.tokens.bound, { colors: 2, text: 1 });
  assert.deepEqual(built.tokens.gaps.colors, { '255,237,150': 1 });
  assert.deepEqual(built.tokens.gaps.text, { 'GD Sherpa 700 13px': 1 });
  delete globalThis.figma; delete globalThis.__cd; delete globalThis.__cdTree;
});
