import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const FORMAT = 'slot-agents/gzip-json-v1';
const MAX_BYTES = 64 * 1024 * 1024;

// Keep revision paths and signed envelopes unchanged. Oversized objects stay
// plain so we never emit a compressed object beyond the decoder's limit.
export async function encodeSnapshot(envelope) {
  const json = JSON.stringify(envelope);
  const bytes = Buffer.byteLength(json);
  if (bytes < 4096 || bytes > MAX_BYTES) return json;
  const data = (await compress(json)).toString('base64');
  const packed = JSON.stringify({ format: FORMAT, data });
  return packed.length < bytes ? packed : json;
}

export async function decodeSnapshot(value) {
  if (value?.format !== FORMAT) return value;
  const raw = await decompress(Buffer.from(value.data, 'base64'), { maxOutputLength: MAX_BYTES });
  return JSON.parse(raw.toString('utf8'));
}
