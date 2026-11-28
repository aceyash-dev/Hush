/*
 * Nullnote crypto core.
 *
 * PBKDF2-SHA-256 (600,000 rounds) -> AES-256-GCM.
 *
 * v3 (current): every message expires 12 hours after sealing. The expiry time, the
 * delivery flags and the work factor are all bound in as AES-GCM additional data, so
 * a link cannot be edited to extend its life, drop the burn flag or weaken the KDF.
 *
 * v1 and v2 (VOIDPOST) still open, unchanged, so older links keep working. They carry
 * no expiry, so they are not subject to the 12-hour rule.
 *
 * Honest limit: there is no server. The 12-hour rule is enforced by this app. It
 * cannot delete a copy of the link that someone already holds.
 */
(function (global) {
  'use strict';

  var ITERATIONS = 600000;
  var LEGACY_ITERATIONS_MIN = 10000;
  var ITERATIONS_MAX = 2000000;
  var SALT_BYTES = 16;
  var IV_BYTES = 12;
  var VERSION = 3;
  var PREFIX = '#vp3.';
  var EXPIRY_MS = 12 * 60 * 60 * 1000;
  var AAD_V1 = 'voidpost|v1';
  var AAD_V2 = 'voidpost|v2';
  var AAD_V3 = 'nullnote|v3';
  var MAX_HASH_LENGTH = 8000;
  var MAX_JSON_LENGTH = 20000;
  var MAX_CIPHER_BYTES = 120000;
  var DURATIONS = [30, 60, 120, 300];
  // 32 symbols, no 0/o or 1/l look-alikes. 256 % 32 === 0, so no modulo bias.
  var PASS_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

  var cryptoApi = global.crypto || null;
  var subtle = cryptoApi ? cryptoApi.subtle : null;

  function supported() {
    return !!(subtle && typeof subtle.encrypt === 'function' &&
      typeof cryptoApi.getRandomValues === 'function' &&
      typeof global.TextEncoder === 'function');
  }

  function randomBytes(n) {
    var out = new Uint8Array(n);
    cryptoApi.getRandomValues(out);
    return out;
  }

  function bytesToB64u(bytes) {
    var arr = new Uint8Array(bytes), bin = '', chunk = 0x8000;
    for (var i = 0; i < arr.length; i += chunk) {
      bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64uToBytes(str) {
    if (typeof str !== 'string' || str.length === 0 || !/^[A-Za-z0-9_-]+$/.test(str)) {
      throw new Error('bad-base64');
    }
    var p = str.replace(/-/g, '+').replace(/_/g, '/');
    var pad = p.length % 4;
    if (pad === 1) throw new Error('bad-base64');
    if (pad) p += new Array(5 - pad).join('=');
    var bin = atob(p), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function deriveKey(passphrase, salt, iterations) {
    var material = new TextEncoder().encode(passphrase.normalize('NFKC'));
    return subtle.importKey('raw', material, 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return subtle.deriveKey(
        { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }

  function flagsOf(meta) {
    return 'b' + (meta.burn ? 1 : 0) + 't' + (meta.timed ? 1 : 0) +
      'd' + meta.duration + 'h' + (meta.hide ? 1 : 0);
  }

  function aadFor(version, iterations, meta) {
    if (version === 1) return new TextEncoder().encode(AAD_V1);
    if (version === 2) return new TextEncoder().encode(AAD_V2 + '|' + iterations + '|' + flagsOf(meta));
    return new TextEncoder().encode(AAD_V3 + '|' + iterations + '|' + flagsOf(meta) + '|x' + meta.expires);
  }

  /* meta: { burn, timed, duration, hide } -> '#vp3.<base64url json>' */
  function encrypt(plaintext, passphrase, meta) {
    var expires = Date.now() + EXPIRY_MS;
    var full = { burn: meta.burn, timed: meta.timed, duration: meta.duration, hide: meta.hide, expires: expires };
    var salt = randomBytes(SALT_BYTES), iv = randomBytes(IV_BYTES);
    return deriveKey(passphrase, salt, ITERATIONS).then(function (key) {
      return subtle.encrypt(
        { name: 'AES-GCM', iv: iv, additionalData: aadFor(VERSION, ITERATIONS, full), tagLength: 128 },
        key, new TextEncoder().encode(plaintext));
    }).then(function (cipher) {
      var payload = {
        v: VERSION,
        i: ITERATIONS,
        s: bytesToB64u(salt),
        u: bytesToB64u(iv),
        c: bytesToB64u(cipher),
        x: expires,
        m: { b: full.burn ? 1 : 0, t: full.timed ? 1 : 0, d: full.duration, h: full.hide ? 1 : 0 }
      };
      return PREFIX + bytesToB64u(new TextEncoder().encode(JSON.stringify(payload)));
    });
  }

  function decrypt(payload, passphrase) {
    return deriveKey(passphrase, payload.salt, payload.iterations).then(function (key) {
      return subtle.decrypt(
        { name: 'AES-GCM', iv: payload.iv,
          additionalData: aadFor(payload.version, payload.iterations, payload.meta), tagLength: 128 },
        key, payload.cipher);
    }).then(function (buf) {
      return new TextDecoder().decode(buf);
    });
  }

  /* True when a v3 message is past its 12 hours. Legacy links have no expiry. */
  function isExpired(meta, now) {
    return typeof meta.expires === 'number' && (now || Date.now()) > meta.expires;
  }

  /* Strict parsing of everything in the fragment. Returns { ok, reason, payload, fingerprint }. */
  function parse(hash) {
    if (typeof hash !== 'string' || hash.length === 0) return { ok: false, reason: 'empty' };
    var raw = hash.charAt(0) === '#' ? hash.slice(1) : hash;
    if (!raw) return { ok: false, reason: 'empty' };
    if (raw.length > MAX_HASH_LENGTH) return { ok: false, reason: 'too-large' };

    var m = /^vp(\d+)\.([A-Za-z0-9_-]+)$/.exec(raw);
    if (!m) return { ok: false, reason: 'format' };
    var declared = parseInt(m[1], 10);
    if (declared < 1) return { ok: false, reason: 'format' };
    if (declared > VERSION) return { ok: false, reason: 'future' };

    var obj;
    try {
      var bytes = b64uToBytes(m[2]);
      if (bytes.length > MAX_JSON_LENGTH) return { ok: false, reason: 'too-large' };
      obj = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      return { ok: false, reason: 'format' };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== declared) {
      return { ok: false, reason: 'format' };
    }

    var it = obj.i;
    if (typeof it !== 'number' || !isFinite(it) || Math.floor(it) !== it ||
        it < LEGACY_ITERATIONS_MIN || it > ITERATIONS_MAX) {
      return { ok: false, reason: 'fields' };
    }

    var expires = null;
    if (declared >= 3) {
      if (typeof obj.x !== 'number' || !isFinite(obj.x) || Math.floor(obj.x) !== obj.x) {
        return { ok: false, reason: 'fields' };
      }
      expires = obj.x;
    }

    var salt, iv, cipher;
    try {
      salt = b64uToBytes(obj.s);
      iv = b64uToBytes(obj.u);
      cipher = b64uToBytes(obj.c);
    } catch (e) {
      return { ok: false, reason: 'fields' };
    }
    if (salt.length < 16 || salt.length > 64) return { ok: false, reason: 'fields' };
    if (iv.length !== 12 && iv.length !== 16) return { ok: false, reason: 'fields' };
    if (cipher.length <= 16 || cipher.length > MAX_CIPHER_BYTES) return { ok: false, reason: 'fields' };

    var rm = (obj.m && typeof obj.m === 'object' && !Array.isArray(obj.m)) ? obj.m : {};
    var duration = DURATIONS.indexOf(rm.d) >= 0 ? rm.d : 60;
    var meta = { burn: rm.b === 1, timed: rm.t === 1, duration: duration, hide: rm.h === 1, expires: expires };

    return {
      ok: true,
      payload: { version: declared, iterations: it, salt: salt, iv: iv, cipher: cipher, meta: meta },
      fingerprint: bytesToB64u(salt).slice(0, 6)
    };
  }

  /* Six random 5-character groups, e.g. "k7pqz m2xhv ...": 150 bits, six words. */
  function generatePassphrase() {
    var groups = 6, bytes = randomBytes(groups * 5), out = [];
    for (var g = 0; g < groups; g++) {
      var word = '';
      for (var i = 0; i < 5; i++) {
        word += PASS_ALPHABET.charAt(bytes[g * 5 + i] % PASS_ALPHABET.length);
      }
      out.push(word);
    }
    return out.join(' ');
  }

  global.NullnoteCrypto = {
    supported: supported,
    encrypt: encrypt,
    decrypt: decrypt,
    parse: parse,
    isExpired: isExpired,
    generatePassphrase: generatePassphrase,
    DURATIONS: DURATIONS,
    EXPIRY_MS: EXPIRY_MS,
    PREFIX: PREFIX
  };
})(typeof window !== 'undefined' ? window : globalThis);
