import { readFileSync, existsSync, statSync, mkdirSync, openSync, closeSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Read a saved CSS (all layers) export without connecting to Figma. */
export function readSpecs(file) {
  const css = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim();
  // shortcut: Figma's blank lines delimit layers; revisit if its CSS export format changes.
  const headings = [...css.matchAll(/\/\*([\s\S]*?)\*\//g)].filter((match) =>
    (match.index === 0 || css.slice(match.index - 3, match.index) === '\n\n\n') &&
    css.slice(match.index + match[0].length, match.index + match[0].length + 2) === '\n\n'
  );
  if (!headings.length || headings[0].index !== 0 ||
      !/(?:^|\n)[a-z-]+:\s*[^\n]+;/.test(css.replace(/\/\*[\s\S]*?\*\//g, ''))) {
    throw new Error('Expected a plain-text Figma export. Use Copy as → Copy as code → CSS (all layers), then save it without reformatting.');
  }
  return {
    source: 'figma-css-export',
    layers: headings.map((heading, i) => ({
      label: heading[1].trim(),
      css: css.slice(heading.index + heading[0].length, headings[i + 1]?.index ?? css.length).trim()
    })),
    limitations: [
      'Flat CSS blocks, not a node tree: no node IDs, parent-child hierarchy, component links, or variable definitions.',
      'Labels may differ from displayed text. Export PNG/SVG assets separately for visual reference.'
    ]
  };
}

export async function readSpecFiles({ cssFile, clipboardFile, assetsDir, url }) {
  if (!!cssFile === !!clipboardFile) throw new Error('Provide exactly one of cssFile or clipboardFile.');
  if (cssFile) {
    if (assetsDir || url) throw new Error('CSS imports cannot fetch assets or refresh a Figma URL.');
    return readSpecs(cssFile);
  }
  const { readNativeSpecs } = await import('./native-specs.js');
  return readNativeSpecs(clipboardFile, { assetsDir, url });
}

export function writeSpecOutput(specs, file, sourceFile) {
  const destination = resolve(file);
  const protectedFiles = [sourceFile, ...Object.values(specs.assets || {}).map((asset) => asset.path)].filter(Boolean);
  if (existsSync(destination)) {
    const output = statSync(destination);
    for (const path of protectedFiles) {
      const input = statSync(path);
      if (input.dev === output.dev && input.ino === output.ino) {
        throw new Error('The output must be a different file from the source CSS, clipboard, or image assets.');
      }
    }
  }
  const json = JSON.stringify(specs, null, 2);
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(descriptor, json); }
    finally { closeSync(descriptor); }
    renameSync(temporary, destination);
  } finally { rmSync(temporary, { force: true }); }
  return destination;
}

export function summarizeSpecs(specs) {
  if (specs.source === 'figma-css-export') return { source: specs.source, layers: specs.layers.length };
  let treeNodes = 0;
  const count = (node) => { treeNodes++; node.children.forEach(count); };
  specs.tree.forEach(count);
  const unresolvedComponents = specs.unresolvedComponents.length;
  const failedImages = Object.values(specs.assets).filter((asset) => asset.status === 'error').length;
  return {
    source: specs.source, selection: specs.selection, nodes: Object.keys(specs.nodes).length, treeNodes,
    components: specs.components.length, variables: specs.variables.length, collections: specs.variableCollections.length,
    overrides: specs.overrideSummary, unresolvedComponents,
    images: Object.keys(specs.assets).length, savedImages: Object.values(specs.assets).filter((asset) => asset.status === 'saved').length,
    failedImages, status: unresolvedComponents || specs.overrideSummary.unresolved || failedImages ? 'partial' : 'complete',
    warnings: specs.warnings
  };
}
