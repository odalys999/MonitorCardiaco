const utf8 = new TextEncoder();
const iterations = 600_000;

export function toBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), character => character.charCodeAt(0));
}

function equalBytes(left, right) {
  let difference = left.length ^ right.length;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ (right[index] ?? 0);
  return difference === 0;
}

export async function equalSecret(left, right) {
  if (!left || !right) return false;
  const digests = await Promise.all([left, right].map(value => crypto.subtle.digest('SHA-256', utf8.encode(value))));
  return equalBytes(...digests.map(bytes => new Uint8Array(bytes)));
}

async function derivePassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function passwordHash(password, salt = crypto.getRandomValues(new Uint8Array(24))) {
  return ['pbkdf2-sha256', iterations, toBase64(salt), toBase64(await derivePassword(password, salt))].join('$');
}

export async function verifyPassword(password, stored) {
  const [algorithm, cost, salt64, hash64, extra] = String(stored ?? '').split('$');
  if (algorithm !== 'pbkdf2-sha256' || cost !== String(iterations) || !salt64 || !hash64 || extra !== undefined) {
    throw new Error('Configuración de eliminación inválida');
  }
  const salt = fromBase64(salt64);
  const expected = fromBase64(hash64);
  if (salt.length < 16 || expected.length !== 32) throw new Error('Configuración de eliminación inválida');
  return equalBytes(await derivePassword(password, salt), expected);
}

async function tokenMaterial(secret) {
  const root = fromBase64(secret ?? '');
  if (root.length !== 32) throw new Error('Configuración de cifrado inválida');
  const material = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey']);
  const salt = utf8.encode('MonitorCardiaco');
  return { material, salt };
}

function tokenCipher(material, salt, usage) {
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt,
    info: utf8.encode('device-token-encryption') }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function encryptToken(token, owner, secret) {
  const { material, salt } = await tokenMaterial(secret);
  const aes = await tokenCipher(material, salt, 'encrypt');
  const mac = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt,
    info: utf8.encode('device-token-fingerprint') }, material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(owner) }, aes, utf8.encode(token),
  ));
  const fingerprint = new Uint8Array(await crypto.subtle.sign('HMAC', mac, utf8.encode(owner + ':' + token)));
  return {
    encrypted: ['aes-gcm-hkdf', toBase64(iv), toBase64(ciphertext)].join('$'),
    fingerprint: toBase64(fingerprint),
  };
}

export async function decryptToken(encrypted, owner, secret) {
  const [format, encodedIv, encodedCipher, extra] = encrypted.split('$');
  if (format !== 'aes-gcm-hkdf' || !encodedIv || !encodedCipher || extra !== undefined) throw new Error('Cifrado inválido');
  const iv = fromBase64(encodedIv);
  if (iv.length !== 12) throw new Error('Cifrado inválido');
  const { material, salt } = await tokenMaterial(secret);
  const aes = await tokenCipher(material, salt, 'decrypt');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(owner) }, aes, fromBase64(encodedCipher),
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
}
