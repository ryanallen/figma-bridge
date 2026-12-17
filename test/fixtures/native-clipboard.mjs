import { compileSchema, parseSchema, encodeBinarySchema } from 'kiwi-schema';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// Synthetic nodes only; no Figma customer data or signed asset links in fixtures.
export const schema = parseSchema(`
struct GUID { uint sessionID; uint localID; }
struct Vector { float x; float y; }
message Parent { GUID guid = 1; string position = 2; }
message Path { GUID[] guids = 1; }
message AssetRef { string key = 1; }
message Reference { GUID guid = 1; AssetRef assetRef = 2; }
message Value { float floatValue = 1; string textValue = 2; bool boolValue = 3; Reference alias = 4; Reference symbolIdValue = 5; Text textDataValue = 6; }
message Data { Value value = 1; string dataType = 2; string resolvedDataType = 3; }
message ModeValue { GUID modeID = 1; Data variableData = 2; }
message Values { ModeValue[] entries = 1; }
message Mode { GUID id = 1; string name = 2; }
message Text { string characters = 1; }
message Symbol { GUID symbolID = 1; Node[] symbolOverrides = 2; float uniformScaleFactor = 3; }
message Property { GUID defID = 1; Value value = 2; Data varValue = 3; }
message PropertyRef { GUID defID = 1; string componentPropNodeField = 2; }
message Image { byte[] hash = 1; }
message Paint { string type = 1; Image image = 2; Data colorVar = 3; }
message Blob { byte[] bytes = 1; }
message Region { GUID[] nodes = 1; }
message Node {
  GUID guid = 1; Parent parentIndex = 2; string type = 3; string name = 4;
  Vector size = 5; Symbol symbolData = 6; GUID overrideKey = 7; Path guidPath = 8;
  Text textData = 9; Node[] derivedSymbolData = 10; string componentKey = 11;
  string sourceLibraryKey = 12; string key = 13; Reference variableSetID = 14;
  string variableResolvedType = 15; Values variableDataValues = 16;
  Mode[] variableSetModes = 17; bool visible = 18; uint64 counter = 19;
  Property[] componentPropAssignments = 20; PropertyRef[] componentPropRefs = 21;
  Paint[] fillPaints = 22; GUID publishID = 23; GUID overriddenSymbolID = 24;
  bool isStateGroup = 25;
}
message Message { Node[] nodeChanges = 1; Region[] clipboardSelectionRegions = 2; string pasteFileKey = 3; Blob[] blobs = 4; }
`);

export const guid = (sessionID, localID) => ({ sessionID, localID });
const node = (id, parent, type, name, more = {}) => ({
  guid: guid(...id), ...(parent ? { parentIndex: { guid: guid(...parent), position: 'a' } } : {}), type, name, visible: true, ...more
});
const override = (path, more) => ({ guidPath: { guids: path.map((id) => guid(...id)) }, ...more });
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
export const imageHash = createHash('sha1').update(png).digest('hex');

export function sampleMessage() {
  return {
    pasteFileKey: 'ExampleKey', clipboardSelectionRegions: [{ nodes: [guid(1, 1)] }],
    blobs: [{ bytes: Uint8Array.from([1, 2, 3]) }],
    nodeChanges: [
      node([0, 0], null, 'DOCUMENT', 'Document'),
      node([0, 1], [0, 0], 'CANVAS', 'Page'),
      node([1, 1], [0, 1], 'FRAME', 'Desktop', { size: { x: 320, y: 200 }, counter: 9007199254740993n }),
      node([1, 3], [1, 1], 'INSTANCE', 'Button', {
        parentIndex: { guid: guid(1, 1), position: 'a' }, size: { x: 120, y: 40 },
        symbolData: { symbolID: guid(10, 1), symbolOverrides: [override([[100, 2]], { textData: { characters: 'Save' } })] }
      }),
      node([1, 2], [1, 1], 'INSTANCE', 'Button', {
        parentIndex: { guid: guid(1, 1), position: 'Z' }, size: { x: 100, y: 32 },
        symbolData: { symbolID: guid(10, 1), symbolOverrides: [
          override([[100, 2]], { textData: { characters: 'Buy' } }),
          override([[100, 3], [300, 2]], { visible: false })
        ] },
        derivedSymbolData: [override([[100, 3], [300, 2]], { size: { x: 12, y: 12 } })],
        componentPropAssignments: [{ defID: guid(90, 1), varValue: { value: { symbolIdValue: { guid: guid(30, 1) } }, dataType: 'SYMBOL_ID' } }]
      }),
      node([10, 1], [0, 1], 'SYMBOL', 'Button definition', { componentKey: 'button-key', sourceLibraryKey: 'library-key' }),
      node([10, 2], [10, 1], 'TEXT', 'Label', { overrideKey: guid(100, 2), textData: { characters: 'Default' } }),
      node([10, 3], [10, 1], 'INSTANCE', 'Icon', {
        overrideKey: guid(100, 3), symbolData: { symbolID: guid(20, 1) },
        componentPropRefs: [{ defID: guid(90, 1), componentPropNodeField: 'OVERRIDDEN_SYMBOL_ID' }]
      }),
      node([20, 1], [0, 1], 'SYMBOL', 'Default icon', { componentKey: 'default-icon' }),
      node([20, 2], [20, 1], 'VECTOR', 'Default shape', { overrideKey: guid(200, 2) }),
      node([30, 1], [0, 1], 'SYMBOL', 'Swapped icon', { componentKey: 'swapped-icon' }),
      node([30, 2], [30, 1], 'VECTOR', 'Swapped shape', { overrideKey: guid(300, 2) }),
      node([50, 1], [0, 1], 'VARIABLE_SET', 'Theme', { key: 'theme', variableSetModes: [
        { id: guid(50, 2), name: 'Light' }, { id: guid(50, 3), name: 'Dark' }
      ] }),
      node([40, 1], [0, 1], 'VARIABLE', 'Spacing', {
        key: 'spacing', variableSetID: { assetRef: { key: 'theme' } }, variableResolvedType: 'FLOAT',
        variableDataValues: { entries: [
          { modeID: guid(50, 2), variableData: { dataType: 'FLOAT', value: { floatValue: 8 } } },
          { modeID: guid(50, 3), variableData: { dataType: 'FLOAT', value: { floatValue: 12 } } }
        ] }
      }),
      node([40, 2], [0, 1], 'VARIABLE', 'Gap', {
        key: 'gap', variableSetID: { guid: guid(50, 1) }, variableResolvedType: 'FLOAT',
        variableDataValues: { entries: [{ modeID: guid(50, 2), variableData: { dataType: 'ALIAS', value: { alias: { assetRef: { key: 'spacing' } } } } }] }
      }),
      node([1, 4], [1, 1], 'RECTANGLE', 'Photo', { fillPaints: [{ type: 'IMAGE', image: { hash: Uint8Array.from(Buffer.from(imageHash, 'hex')) } }] })
    ]
  };
}

export function packClipboard(schemaBytes, messageBytes, metadata = {}) {
  const header = Buffer.alloc(12);
  header.write('fig-kiwi'); header.writeUInt32LE(106, 8);
  const parts = [header];
  for (const bytes of [schemaBytes, messageBytes]) {
    const size = Buffer.alloc(4); size.writeUInt32LE(bytes.length);
    parts.push(size, bytes);
  }
  const meta = Buffer.from(JSON.stringify({ fileKey: 'ExampleKey', selectedNodeData: '1:1|4|0|0', ...metadata })).toString('base64');
  return `<span data-metadata="&lt;!--(figmeta)${meta}(/figmeta)--&gt;" data-buffer="&lt;!--(figma)${Buffer.concat(parts).toString('base64')}(/figma)--&gt;"></span>`;
}

export function makeClipboard({ message = sampleMessage(), metadata, compression = deflateRawSync } = {}) {
  const codec = compileSchema(schema);
  return packClipboard(deflateRawSync(encodeBinarySchema(schema)), compression(codec.encodeMessage(message)), metadata);
}
