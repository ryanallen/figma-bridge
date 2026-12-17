import { readFileSync, statSync, mkdirSync, lstatSync, openSync, closeSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MAX_CLIPBOARD_BYTES } from './native-payload.js';
export { MAX_CLIPBOARD_BYTES } from './native-payload.js';

const ASSET_HOSTS = new Set(['s3-alpha-sig.figma.com', 's3-alpha.figma.com']);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
const idOf = (guid) => guid && Number.isSafeInteger(guid.sessionID) && guid.sessionID >= 0 &&
  Number.isSafeInteger(guid.localID) && guid.localID >= 0 ? `${guid.sessionID}:${guid.localID}` : null;

export function parseFigmaUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Expected a Figma Design file URL.'); }
  const match = url.pathname.match(/^\/(?:design|file)\/([a-zA-Z0-9]+)(?:\/|$)/);
  const nodeId = url.searchParams.get('node-id')?.replace(/-/g, ':');
  if (url.protocol !== 'https:' || !['www.figma.com', 'figma.com'].includes(url.hostname) ||
      url.port || url.username || url.password || !match || (nodeId && !/^\d+:\d+$/.test(nodeId))) {
    throw new Error('Expected an https://www.figma.com/design/… URL with an optional numeric node-id.');
  }
  // Only pass the file and selection to the browser, not sharing/tracking parameters.
  const viewerUrl = `https://www.figma.com/design/${match[1]}` + (nodeId ? `?node-id=${nodeId.replace(':', '-')}` : '');
  return { fileKey: match[1], nodeId, viewerUrl };
}


function jsonValue(key, value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return key === 'hash' ? Buffer.from(value).toString('hex') :
    { encoding: 'base64', data: Buffer.from(value).toString('base64') };
  return value;
}

function buildSpecs({ message, metadata, formatVersion }, expectedUrl) {
  const fileKey = metadata.fileKey || message.pasteFileKey;
  if (typeof fileKey !== 'string' || !/^[a-zA-Z0-9]+$/.test(fileKey)) throw new Error('Clipboard is missing its Figma file key.');
  if (metadata.fileKey && message.pasteFileKey && metadata.fileKey !== message.pasteFileKey) {
    throw new Error('Clipboard file metadata does not match its native payload.');
  }
  const byId = new Map(), byKey = new Map(), children = new Map();
  for (const node of message.nodeChanges) {
    const id = idOf(node.guid);
    if (!id || byId.has(id)) throw new Error('Clipboard contains invalid or duplicate node IDs.');
    byId.set(id, node);
    if (node.key || node.componentKey) byKey.set(node.key || node.componentKey, id);
    const parent = idOf(node.parentIndex?.guid);
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node);
    }
  }
  for (const nodes of children.values()) nodes.sort((a, b) => {
    const x = a.parentIndex.position || '', y = b.parentIndex.position || '';
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const selection = [...new Set((message.clipboardSelectionRegions || []).flatMap((region) => region.nodes || []).map(idOf))];
  if (!selection.length && typeof metadata.selectedNodeData === 'string') {
    selection.push(...metadata.selectedNodeData.match(/\d+:\d+(?=\|)/g) || []);
  }
  if (!selection.length || selection.some((id) => !byId.has(id))) throw new Error('Cannot identify the copied selection. Copy the frame again.');
  if (expectedUrl) {
    const expected = parseFigmaUrl(expectedUrl);
    if (fileKey !== expected.fileKey || (expected.nodeId && (selection.length !== 1 || selection[0] !== expected.nodeId))) {
      throw new Error('Copied selection does not match the requested Figma URL. Select that frame and copy again.');
    }
  }

  const warnings = [];
  const referenceId = (reference) => idOf(reference?.guid || reference) || byKey.get(reference?.assetRef?.key) || null;
  function propertyValue(id, context, seen = new Set()) {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const assignment = context.assignments.get(id);
    if (assignment) return assignment.varValue?.value || assignment.value;
    const parent = idOf(context.definitions.get(id)?.parentPropDefId);
    return parent ? propertyValue(parent, context, seen) : undefined;
  }
  function applyProperties(original, context) {
    if (!context) return original;
    let node = { ...original };
    const references = [...(node.componentPropRefs || []), ...(node.parameterConsumptionMap?.entries || [])
      .filter((entry) => entry.variableData?.value?.propRefValue)
      .map((entry) => ({ defID: entry.variableData.value.propRefValue.defId, componentPropNodeField: entry.variableField }))];
    for (const reference of references) {
      if (reference.isDeleted) continue;
      const value = propertyValue(idOf(reference.defID), context);
      if (!value) continue;
      switch (reference.componentPropNodeField) {
        case 'VISIBLE': if (typeof value.boolValue === 'boolean') node.visible = value.boolValue; break;
        case 'TEXT_DATA': {
          const text = value.textDataValue ?? value.textValue;
          if (text !== undefined && text !== null) node.textData = typeof text === 'string' ? { characters: text } : text;
          break;
        }
        case 'OVERRIDDEN_SYMBOL_ID': {
          const reference = value.symbolIdValue || value.guidValue;
          if (idOf(reference?.guid || reference) || reference?.assetRef?.key) {
            node.overriddenSymbolID = reference.guid || reference;
          }
          break;
        }
      }
    }
    return node;
  }
  let expandedCount = 0;
  const overrides = [], unresolvedComponents = [];
  const overrideKey = (node) => idOf(node.overrideKey) || idOf(node.guid);
  const aliases = (node) => new Set([overrideKey(node), idOf(node.guid), idOf(node.publishID)].filter(Boolean));
  const merge = (base, patch) => ({ ...base, ...patch,
    ...(patch.symbolData ? { symbolData: { ...base.symbolData, ...patch.symbolData } } : {}) });
  function descend(patches, keys) {
    const result = new Map();
    for (const [path, records] of patches) {
      const slash = path.indexOf('/');
      if (slash < 0 || !keys.has(path.slice(0, slash))) continue;
      const rest = path.slice(slash + 1);
      for (const record of records) record.matchedDepth = Math.max(record.matchedDepth, record.path.length - rest.split('/').length);
      result.set(rest, [...(result.get(rest) || []), ...records]);
    }
    return result;
  }
  function walk(original, parentId = null, prefix = '', contexts = [], ancestors = new Set()) {
    const sourceId = idOf(original.guid), id = prefix ? `${prefix}/${sourceId}` : sourceId;
    if (ancestors.has(sourceId) || ancestors.size > 100 || ++expandedCount > 100000) {
      throw new Error('Cyclic or excessively large Figma hierarchy.');
    }
    const nextAncestors = new Set(ancestors).add(sourceId);
    const keys = aliases(original);
    let node = applyProperties(original, contexts[0]);
    for (const context of contexts) {
      for (const alias of keys) {
        for (const record of context.patches.get(alias) || []) {
          node = merge(node, record.patch);
          record.applied = true;
        }
      }
    }
    const baseComponentId = node.type === 'INSTANCE' ? idOf(node.symbolData?.symbolID) : null;
    const componentReference = node.type === 'INSTANCE' ? node.overriddenSymbolID || node.symbolData?.symbolID : null;
    const componentId = referenceId(componentReference);
    const target = byId.get(componentId), component = target?.type === 'SYMBOL' ? target : null;
    const unresolved = node.type === 'INSTANCE' && !component;
    const componentKey = componentReference?.assetRef?.key;
    if (unresolved) unresolvedComponents.push({ instanceId: id, sourceId, componentId, baseComponentId, ...(componentKey ? { componentKey } : {}) });
    let descendants = children.get(sourceId) || [], childPrefix = prefix;
    let childContexts = node.type === 'INSTANCE' ? contexts.map((context) => ({ ...context, patches: descend(context.patches, keys) })) : contexts;
    if (node.type === 'INSTANCE') {
      const patches = new Map();
      for (const [kind, values] of [['authored', node.symbolData?.symbolOverrides], ['derived', node.derivedSymbolData]]) {
        for (const patch of values || []) {
          const path = (patch.guidPath?.guids || []).map(idOf);
          const record = { patch, path, kind, instanceId: id, sourceId, componentId, baseComponentId, applied: false, matchedDepth: 0 };
          overrides.push(record);
          const key = path.join('/');
          if (!patches.has(key)) patches.set(key, []);
          patches.get(key).push(record);
        }
      }
      if (component) {
        let base = component;
        for (const key of ['', ...aliases(component)]) {
          for (const record of patches.get(key) || []) {
            base = merge(base, record.patch);
            record.applied = true;
          }
        }
        node = merge(base, node);
      }
      const assignments = new Map((node.componentPropAssignments || []).map((assignment) => [idOf(assignment.defID), assignment]));
      const definitions = new Map((component?.componentPropDefs || []).map((definition) => [idOf(definition.id), definition]));
      childContexts = [{ patches, assignments, definitions }, ...childContexts];
      if (component && !descendants.length) {
        descendants = children.get(componentId) || [];
        childPrefix = id;
      }
      if (unresolved) {
        for (const context of childContexts) {
          for (const records of context.patches.values()) {
            for (const record of records) record.blockedByInstanceId = id;
          }
        }
      }
    }
    const { guid, phase, parentIndex, symbolData, derivedSymbolData, overrideKey: nativeOverrideKey, guidPath, ...properties } = node;
    return {
      ...properties, id, sourceId, parentId,
      ...(node.type === 'INSTANCE' ? { componentId } : {}),
      ...(unresolved ? { componentStatus: 'unresolved', baseComponentId, ...(componentKey ? { componentKey } : {}) } : {}),
      children: descendants.map((child) => walk(child, id, childPrefix, childContexts, nextAncestors))
    };
  }
  // shortcut: use recorded layout and overrides; a rendering backend is needed to recompute Figma layout.
  const tree = selection.map((id) => walk(byId.get(id)));
  const pathCache = new Map();
  // Figma keeps earlier swaps and variants; only classify paths whose first absent layer belongs to one of them.
  function definitionTarget(componentId, path, seen = new Set()) {
    const cacheKey = `${componentId}/${path.join('/')}`;
    if (pathCache.has(cacheKey)) return pathCache.get(cacheKey);
    if (seen.has(cacheKey) || seen.size > 100 || !path.length) return null;
    const component = byId.get(componentId);
    if (!component) return null;
    const nextSeen = new Set(seen).add(cacheKey);
    const parentId = idOf(component.parentIndex?.guid);
    const variants = byId.get(parentId)?.isStateGroup ? children.get(parentId).filter((node) => node.type === 'SYMBOL') : [component];
    const visited = new Set();
    let target = null;
    function contains(node) {
      const id = idOf(node.guid);
      if (visited.has(id)) return false;
      visited.add(id);
      if (aliases(node).has(path[0])) {
        if (path.length === 1) target = id;
        else if (node.type === 'INSTANCE') target = [idOf(node.symbolData?.symbolID), idOf(node.overriddenSymbolID)]
          .map((id) => definitionTarget(id, path.slice(1), nextSeen)).find(Boolean) || null;
        if (target) return true;
      }
      return node.type !== 'INSTANCE' && (children.get(id) || []).some(contains);
    }
    variants.some(contains);
    pathCache.set(cacheKey, target);
    return target;
  }
  const overrideDiagnostics = overrides.filter((record) => !record.applied).map(({ patch, path, kind, instanceId, sourceId, componentId, baseComponentId, matchedDepth, blockedByInstanceId }) => {
    const inactiveTargetId = !blockedByInstanceId && [componentId, baseComponentId].map((id) => definitionTarget(id, path.slice(0, matchedDepth + 1))).find(Boolean);
    return {
      instanceId, sourceId, componentId, kind, path, fields: Object.keys(patch).filter((key) => key !== 'guidPath'),
      status: inactiveTargetId ? 'inactive' : 'unresolved',
      ...(inactiveTargetId ? { inactiveTargetId } : {}),
      ...(blockedByInstanceId ? { blockedByInstanceId } : {})
    };
  });
  const overrideSummary = {
    applied: overrides.filter((record) => record.applied).length,
    inactive: overrideDiagnostics.filter((record) => record.status === 'inactive').length,
    unresolved: overrideDiagnostics.filter((record) => record.status === 'unresolved').length
  };
  if (overrideSummary.unresolved) warnings.push(`Unresolved instance overrides: ${overrideSummary.unresolved}. See overrideDiagnostics; original records are preserved in nodes.`);
  if (unresolvedComponents.length) warnings.push(`Unresolved component instances: ${unresolvedComponents.length}. Requested definitions are unavailable; no base component was substituted. See unresolvedComponents.`);
  const missingParents = [...byId.values()].filter((node) => node.parentIndex && !byId.has(idOf(node.parentIndex.guid))).length;
  const missingComponents = [...byId.values()].filter((node) => node.type === 'INSTANCE' && !byId.has(idOf(node.symbolData?.symbolID))).length;
  if (missingParents) warnings.push(`${missingParents} parent references are outside the copied payload.`);
  if (missingComponents) warnings.push(`${missingComponents} component definitions are missing from the copied payload.`);
  const components = [...byId].filter(([, node]) => node.type === 'SYMBOL').map(([id, node]) => ({
    id, name: node.name, key: node.componentKey, sourceLibraryKey: node.sourceLibraryKey,
    children: (children.get(id) || []).map((child) => idOf(child.guid))
  }));
  const variables = [...byId].filter(([, node]) => node.type === 'VARIABLE').map(([id, node]) => ({
    id, name: node.name, key: node.key, type: node.variableResolvedType,
    collectionId: referenceId(node.variableSetID),
    valuesByMode: Object.fromEntries((node.variableDataValues?.entries || []).map(({ modeID, variableData }) => [idOf(modeID), {
      ...variableData,
      ...(variableData?.value?.alias ? { aliasId: referenceId(variableData.value.alias) } : {})
    }]))
  }));
  const variableCollections = [...byId].filter(([, node]) => node.type === 'VARIABLE_SET').map(([id, node]) => ({
    id, name: node.name, key: node.key,
    modes: (node.variableSetModes || []).map((mode) => ({ ...mode, id: idOf(mode.id) }))
  }));
  if (variables.some((variable) => !byId.has(variable.collectionId))) warnings.push('Some variable collections are not included in this copy.');
  if (variables.some((variable) => Object.values(variable.valuesByMode).some((value) => value.value?.alias && !byId.has(value.aliasId)))) {
    warnings.push('Some variable aliases refer to definitions not included in this copy.');
  }
  const nodes = Object.fromEntries([...byId].map(([id, node]) => [id, {
    ...node, id, parentId: idOf(node.parentIndex?.guid), children: (children.get(id) || []).map((child) => idOf(child.guid)),
    ...(node.type === 'INSTANCE' ? { componentId: idOf(node.symbolData?.symbolID) } : {})
  }]));
  return JSON.parse(JSON.stringify({
    source: 'figma-native-clipboard', formatVersion, fileKey, selection, tree, nodes,
    components, variables, variableCollections, overrideSummary, overrideDiagnostics, unresolvedComponents, blobs: message.blobs || [], assets: {}, warnings,
    limitations: [
      'Figma uses a private clipboard format. The copy contains the selected nodes and their included dependencies, not entire remote libraries.',
      'Component links are references within this snapshot; external library file URLs are not supplied by the clipboard.',
      'The expanded tree applies active instance overrides; it does not run Figma layout, variable evaluation, or vector rendering.',
      'Unavailable component definitions remain unresolved in the tree; only supplied instance properties and children are retained. See unresolvedComponents.'
    ]
  }, jsonValue));
}

function imageExtension(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217) return 'jpg';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(bytes.toString('ascii', 8, 12))) return 'avif';
  throw new Error('Asset is not a supported PNG, JPEG, GIF, WebP, or AVIF image.');
}

async function saveAssets(specs, imageHashes, assetsDir, signal) {
  const sources = new Map(Object.entries(imageHashes || {}));
  const collect = (value) => {
    if (!value || typeof value !== 'object') return;
    const hash = value.image?.hash;
    if (hash && !sources.has(hash)) sources.set(hash, null);
    Object.values(value).forEach(collect);
  };
  collect(specs.nodes);
  if (sources.size > 4096) throw new Error('Clipboard contains too many image assets.');
  let totalBytes = 0;
  for (const [hash, source] of sources) {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{40}$/i.test(hash)) throw new Error('Invalid clipboard image hash.');
    const asset = specs.assets[hash] = source ? { status: 'available' } : { status: 'unavailable', needsFreshCopy: true };
    if (!assetsDir) continue;
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('Image download timed out.')), 20000);
    try {
      for (const [extension, mimeType] of Object.entries(IMAGE_TYPES)) {
        const path = join(resolve(assetsDir), `${hash}.${extension}`);
        let existing;
        try { existing = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!existing) continue;
        if (!existing.isFile() || existing.size > 32 * 1024 * 1024) throw new Error('Asset destination already exists with different data.');
        const bytes = readFileSync(path);
        if (createHash('sha1').update(bytes).digest('hex') !== hash.toLowerCase() || imageExtension(bytes) !== extension) {
          throw new Error('Asset destination already exists with different data.');
        }
        Object.assign(asset, { status: 'saved', path, bytes: bytes.length, mimeType, cached: true });
        delete asset.needsFreshCopy;
        break;
      }
      if (asset.status === 'saved') continue;
      if (!source) throw new Error('Figma did not include a download link for this image. Wait for the viewer to finish loading and copy again.');
      const url = new URL(source);
      if (url.protocol !== 'https:' || !ASSET_HOSTS.has(url.hostname) || url.port || url.username || url.password) {
        throw new Error('Unsupported Figma image host.');
      }
      if (totalBytes >= 128 * 1024 * 1024) throw new Error('Image download exceeds the total size limit.');
      const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: controller.signal });
      if (!response.ok) {
        await response.body?.cancel();
        asset.httpStatus = response.status;
        if (response.status === 403) asset.needsFreshCopy = true;
        throw new Error(`Image returned HTTP ${response.status}. Copy again in a freshly loaded Figma viewer to request valid download links.`);
      }
      if (!response.headers.get('content-type')?.startsWith('image/')) {
        await response.body?.cancel();
        throw new Error('Asset response is not an image.');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        totalBytes += chunk.length;
        if (size > 32 * 1024 * 1024 || totalBytes > 128 * 1024 * 1024) throw new Error('Image download exceeds the size limit.');
        chunks.push(chunk);
      }
      controller.signal.throwIfAborted();
      const bytes = Buffer.concat(chunks, size);
      const extension = imageExtension(bytes);
      if (createHash('sha1').update(bytes).digest('hex') !== hash.toLowerCase()) throw new Error('Downloaded image does not match the clipboard image hash.');
      const path = join(resolve(assetsDir), `${hash}.${extension}`);
      mkdirSync(assetsDir, { recursive: true });
      let existing;
      try { existing = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (existing) {
        if (!existing.isFile() || existing.size !== bytes.length || !readFileSync(path).equals(bytes)) throw new Error('Asset destination already exists with different data.');
      } else {
        const descriptor = openSync(path, 'wx', 0o600);
        try {
          try { writeFileSync(descriptor, bytes); }
          finally { closeSync(descriptor); }
        } catch (error) {
          rmSync(path, { force: true });
          throw error;
        }
      }
      Object.assign(asset, { status: 'saved', path, bytes: size, mimeType: IMAGE_TYPES[extension] });
    } catch (error) {
      signal?.throwIfAborted();
      asset.status = 'error';
      // Never include signed asset URLs, including fetch error causes, in output.
      asset.error = error instanceof TypeError ? 'Image download failed or used an unsupported URL.' : error.message;
      specs.warnings.push(`Image ${hash}: ${asset.error}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  if (sources.size && !assetsDir) specs.warnings.push('Images were not downloaded. Supply an assets directory to save them while their links are valid.');
}

// Kiwi allocates collections before validation. A separate process enforces its
// own heap cap even when the caller was started with a larger Node heap limit.
function decodeClipboard(input, signal) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_CLIPBOARD_BYTES) {
    return Promise.reject(new Error('Clipboard input must be text smaller than 16 MiB.'));
  }
  return new Promise((resolve, reject) => {
    // Keep any OS crash artifacts out of the user's project and remove them on exit.
    const directory = mkdtempSync(join(tmpdir(), 'figma-bridge-decode-'));
    const { NODE_OPTIONS, ...environment } = process.env;
    let child;
    try {
      child = fork(fileURLToPath(new URL('./native-decode-process.js', import.meta.url)), [], {
        cwd: directory, env: environment, serialization: 'advanced',
        execArgv: ['--max-old-space-size=128', '--max-semi-space-size=16', '--stack-size=4096'],
        windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
    } catch (error) {
      rmSync(directory, { recursive: true, force: true }); reject(error); return;
    }
    let done = false;
    const closed = new Promise(resolve => child.once('close', resolve));
    const finish = async (error, payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      child.kill('SIGKILL');
      await closed;
      try { rmSync(directory, { recursive: true, force: true }); }
      catch (cleanupError) { error ||= cleanupError; }
      error ? reject(error) : resolve(payload);
    };
    const cancel = () => finish(signal.reason || new Error('Clipboard decoding cancelled.'));
    const timer = setTimeout(() => finish(new Error('Clipboard decoding timed out.')), 10000);
    child.once('message', message => finish(message.error ? new Error(message.error) : null, message.payload));
    child.once('error', error => finish(error));
    child.once('exit', () => finish(new Error('Clipboard decoder exceeded its memory limit or exited unexpectedly.')));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    else child.send(input, error => { if (error) finish(error); });
  });
}

export async function readClipboardSpecs(input, { assetsDir, url, signal } = {}) {
  signal?.throwIfAborted();
  let payload;
  try { payload = await decodeClipboard(input, signal); }
  catch (error) { throw new Error(`Cannot decode Figma clipboard: ${error.message}`); }
  const specs = buildSpecs(payload, url);
  await saveAssets(specs, payload.metadata.imageHashes, assetsDir, signal);
  return specs;
}

export async function readNativeSpecs(file, options) {
  if (statSync(file).size > MAX_CLIPBOARD_BYTES) throw new Error('Clipboard file exceeds 16 MiB.');
  return readClipboardSpecs(readFileSync(file, 'utf8'), options);
}
