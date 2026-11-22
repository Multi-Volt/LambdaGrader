/*
 * Backup files. A backup holds names, IDs and scores, so it can be locked with a
 * passphrase: AES-256-GCM with a key from PBKDF2-SHA-256 (600,000 rounds, random salt).
 * Uses the browser's WebCrypto only. Nothing here touches the network.
 */
(function (g) {
  'use strict';
  const FORMAT = 'lambdagrader-backup';
  const ITERATIONS = 600000;
  const subtle = () => {
    const s = (g.crypto || globalThis.crypto || {}).subtle;
    if (!s) throw new Error('Locked backups need a secure page (https or a file opened from disk).');
    return s;
  };

  const b64 = (buf) => {
    let s = '';
    const a = new Uint8Array(buf);
    for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  async function deriveKey(pass, salt, iterations) {
    const base = await subtle().importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  /** Returns the backup file text. Without a passphrase the data is plain JSON. */
  async function pack(data, pass) {
    if (!pass) return JSON.stringify(data, null, 1);
    const salt = g.crypto.getRandomValues(new Uint8Array(16));
    const iv = g.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(pass, salt, ITERATIONS);
    const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(data)));
    return JSON.stringify({ format: FORMAT, locked: true, kdf: { name: 'PBKDF2-SHA-256', iterations: ITERATIONS, salt: b64(salt) }, cipher: { name: 'AES-256-GCM', iv: b64(iv) }, data: b64(ct) });
  }

  const isLocked = (obj) => !!(obj && obj.format === FORMAT && obj.locked);

  /** Parses backup text. Calls askPass() for a locked file. Throws on a wrong passphrase. */
  async function unpack(text, askPass) {
    const obj = JSON.parse(text);
    if (!isLocked(obj)) return obj;
    const pass = await askPass();
    if (!pass) throw new Error('Restore cancelled.');
    const iterations = Number(obj.kdf && obj.kdf.iterations);
    if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 10000000) throw new Error('This locked backup has invalid settings.');
    const key = await deriveKey(pass, unb64(obj.kdf.salt), iterations);
    let plain;
    try {
      plain = await subtle().decrypt({ name: 'AES-GCM', iv: unb64(obj.cipher.iv) }, key, unb64(obj.data));
    } catch {
      throw new Error('Wrong passphrase, or the file was changed.');
    }
    return JSON.parse(new TextDecoder().decode(plain));
  }

  g.Backup = { pack, unpack, isLocked, ITERATIONS };
})(window);
