import { inflateRawSync } from 'node:zlib';
import { compileSchema, decodeBinarySchema } from 'kiwi-schema';
import { Decompress } from 'fzstd';

export const MAX_CLIPBOARD_BYTES = 16 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;

function decompress(bytes, limit) {
  if (bytes.readUInt32LE(0) !== 0xfd2fb528) return inflateRawSync(bytes, { maxOutputLength: limit });
  // Check each Zstd frame before fzstd allocates its window (including concatenated frames).
  for (let p = 0; p < bytes.length;) {
    if (p + 6 > bytes.length || bytes.readUInt32LE(p) !== 0xfd2fb528) throw new Error('Invalid Zstd frame.');
    const flags = bytes[p + 4], single = flags & 32;
    let offset = p + 5;
    if (!single) {
      const window = bytes[offset++];
      if (2 ** (10 + (window >> 3)) * (1 + (window & 7) / 8) > limit) throw new Error('Zstd window exceeds the size limit.');
    }
    offset += [0, 1, 2, 4][flags & 3];
    const sizeBytes = flags >> 6 ? 1 << (flags >> 6) : single ? 1 : 0;
    if (offset + sizeBytes > bytes.length) throw new Error('Truncated Zstd header.');
    let size = 0n;
    for (let i = sizeBytes - 1; i >= 0; i--) size = (size << 8n) | BigInt(bytes[offset + i]);
    if (sizeBytes === 2) size += 256n;
    if (size > BigInt(limit)) throw new Error('Zstd content exceeds the size limit.');
    offset += sizeBytes;
    let last;
    do {
      if (offset + 3 > bytes.length) throw new Error('Truncated Zstd block.');
      const block = bytes.readUIntLE(offset, 3), type = (block >> 1) & 3;
      if (type === 3) throw new Error('Invalid Zstd block.');
      last = block & 1;
      offset += 3 + (type === 1 ? 1 : block >> 3);
    } while (!last);
    p = offset + (flags & 4 ? 4 : 0);
    if (p > bytes.length) throw new Error('Truncated Zstd frame.');
  }
  const chunks = [];
  let size = 0;
  const stream = new Decompress((chunk) => {
    size += chunk.length;
    if (size > limit) throw new Error('Decoded clipboard exceeds the size limit.');
    chunks.push(Buffer.from(chunk));
  });
  stream.push(bytes, true);
  return Buffer.concat(chunks, size);
}

export function nativePayload(input) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard input must be text smaller than 16 MiB.');
  }
  let html = input.trim();
  if (html.startsWith('{')) {
    const saved = JSON.parse(html);
    html = saved['text/html'] ?? saved.html;
  }
  if (typeof html !== 'string') throw new Error('The capture does not contain text/html clipboard data.');
  const data = html.match(/\(figma\)([A-Za-z0-9+/=]+)\(\/figma\)/);
  const meta = html.match(/\(figmeta\)([A-Za-z0-9+/=]+)\(\/figmeta\)/);
  if (!data || !meta) throw new Error('No native Figma clipboard data. Use normal Copy on a selected frame, not Copy as CSS or Copy link.');
  const metadata = JSON.parse(Buffer.from(meta[1], 'base64').toString('utf8'));
  const bytes = Buffer.from(data[1], 'base64');
  if (bytes.length < 20 || bytes.toString('ascii', 0, 8) !== 'fig-kiwi') throw new Error('Unsupported Figma clipboard header.');
  const chunks = [];
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 4 > bytes.length) throw new Error('Truncated Figma clipboard chunk.');
    const size = bytes.readUInt32LE(offset);
    offset += 4;
    if (size < 4 || offset + size > bytes.length || chunks.length === 2) throw new Error('Invalid Figma clipboard chunks.');
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (chunks.length !== 2) throw new Error('Expected a schema and message in the Figma clipboard.');
  const schema = decodeBinarySchema(decompress(chunks[0], 4 * 1024 * 1024));
  const names = new Set();
  const safeName = (name) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(name) && !['__proto__', 'constructor', 'prototype', 'ByteBuffer'].includes(name);
  for (const definition of schema.definitions) {
    if (!safeName(definition.name) || names.has(definition.name) || definition.fields.length > 10000 ||
        definition.fields.some((field) => !safeName(field.name)) ||
        (definition.kind === 'STRUCT' && !definition.fields.length)) {
      throw new Error('Unsafe or unsupported native clipboard schema.');
    }
    names.add(definition.name);
  }
  if (names.size > 10000 || !names.has('Message')) throw new Error('Unsupported native clipboard schema.');
  const message = compileSchema(schema).decodeMessage(decompress(chunks[1], MAX_DECODED_BYTES));
  if (!Array.isArray(message.nodeChanges) || !message.nodeChanges.length || message.nodeChanges.length > 100000) {
    throw new Error('Clipboard does not contain a supported Figma node selection.');
  }
  return { message, metadata, formatVersion: bytes.readUInt32LE(8) };
}
