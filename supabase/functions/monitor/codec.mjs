const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const magic = [0x4d, 0x43, 0x48, 1];
const maxBytes = 8 * 1024 * 1024;
const maxRows = 1000;
const minInt64 = -(1n << 63n);
const maxInt64 = (1n << 63n) - 1n;

export function timestamp(value) {
  if (typeof value !== 'string' || !/^(0|-?[1-9]\d{0,18})$/.test(value)) throw new Error('Tiempo inválido');
  const integer = BigInt(value);
  if (integer < minInt64 || integer > maxInt64) throw new Error('Tiempo fuera de rango');
  return integer;
}

export function validValue(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || textEncoder.encode(value).length > 4096) return false;
  // Store the original JSON scalar lexeme. Never map numbers through an IEEE 754 number.
  return /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false)$/.test(value)
    || (/^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"$/.test(value)
      && textDecoder.decode(textEncoder.encode(value)) === value);
}

function putVarint(header, value) {
  while (value > 127n) {
    header.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  header.push(Number(value));
}

function pushString(parts, value) {
  const bytes = textEncoder.encode(value);
  const length = [];
  putVarint(length, BigInt(bytes.length));
  parts.push(Uint8Array.from(length), bytes);
}

export function encodeBlock(device, variable, rows) {
  if (!rows.length || rows.length > maxRows) throw new Error('Tamaño de bloque inválido');
  const parts = [Uint8Array.from(magic)];
  pushString(parts, device);
  pushString(parts, variable);
  const size = [];
  putVarint(size, BigInt(rows.length));
  parts.push(Uint8Array.from(size));
  let previous = null;

  for (const row of rows) {
    const time = timestamp(row.timestamp);
    if (previous !== null && time <= previous) throw new Error('Bloque desordenado');
    if (!validValue(row.value)) throw new Error('Valor inválido');
    const header = [];
    putVarint(header, previous === null ? (time >= 0n ? time * 2n : -time * 2n - 1n) : time - previous);
    const bytes = row.value === null ? null : textEncoder.encode(row.value);
    putVarint(header, bytes ? BigInt(bytes.length + 1) : 0n);
    parts.push(Uint8Array.from(header));
    if (bytes) parts.push(bytes);
    previous = time;
  }

  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function decodeBlock(bytes) {
  if (bytes.length > maxBytes || !magic.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Formato de bloque inválido');
  }
  let offset = magic.length;

  function readVarint() {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++];
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        if (value > (1n << 64n) - 1n || (byte === 0 && shift > 0n)) break;
        return value;
      }
    }
    throw new Error('Varint inválido');
  }

  function readString(length, max) {
    if (length > max || length > bytes.length - offset) throw new Error('Bloque truncado');
    const value = textDecoder.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  }

  const device = readString(Number(readVarint()), 128);
  const variable = readString(Number(readVarint()), 512);
  const count = Number(readVarint());
  if (count < 1 || count > maxRows) throw new Error('Cantidad inválida');
  const rows = [];
  let previous = null;
  for (let index = 0; index < count; index++) {
    const encodedTime = readVarint();
    const time = previous === null
      ? (encodedTime & 1n ? -(encodedTime + 1n) / 2n : encodedTime / 2n)
      : previous + encodedTime;
    if (time < minInt64 || time > maxInt64 || (previous !== null && time <= previous)) throw new Error('Tiempo inválido');
    const length = Number(readVarint());
    const value = length === 0 ? null : readString(length - 1, 4096);
    if (!validValue(value)) throw new Error('Valor inválido');
    rows.push({ timestamp: time.toString(), value });
    previous = time;
  }
  if (offset !== bytes.length) throw new Error('Contenido binario sobrante');
  return { device, variable, rows };
}

export function originalSize(rows) {
  return textEncoder.encode(JSON.stringify(rows)).length;
}

export async function limitedBytes(stream, limit = maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error('El bloque excede el tamaño permitido');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
}

export async function gzip(bytes) {
  return limitedBytes(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')));
}

export async function gunzip(bytes) {
  return limitedBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')));
}

export async function hash(bytes) {
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}
