/**
 * Identity and signatures. Works unchanged in browsers and Node; the hybrid server algorithm also
 * needs an ML-DSA-65 implementation installed with `installMlDsa65` (the server does that).
 *
 * Every signed object is `{ body, key, sig, alg }`. The signature covers a domain tag plus the
 * canonical JSON of `body`, so a signature made for one purpose can never be replayed as another.
 *
 * Crypto agility: `alg` names the signature algorithm and verifiers dispatch on it. An object
 * without `alg` was made before the field existed and is Ed25519. An identity id is bound to its
 * algorithm (see `idFromPublicKey`), so a key can never be presented under another algorithm.
 */
import * as ed from '@noble/ed25519';
import { sha256, sha512 } from '@noble/hashes/sha2.js';

// noble-ed25519 needs a synchronous SHA-512 for its sync API.
ed.hashes.sha512 = sha512;

const enc = new TextEncoder();
const HEX = '0123456789abcdef';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i]! >> 4]! + HEX[bytes[i]! & 15]!;
  return s;
}

/** Strict hex decoding: lowercase or uppercase digits only, even length. Returns null on anything else. */
export function fromHex(hex: unknown, expectedBytes?: number): Uint8Array | null {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  if (expectedBytes !== undefined && hex.length !== expectedBytes * 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic JSON: object keys sorted, no whitespace. Rejects values JSON cannot represent
 * faithfully (non-finite numbers, undefined inside arrays, functions) so that two parties always
 * hash identical bytes for an identical value.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return '[' + value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof value}`);
  }
}

/**
 * Signature algorithms.
 *
 * - `ed25519`: player identities (browsers have no audited ML-DSA implementation yet).
 * - `ed25519+ml-dsa-65`: server identities. A hybrid of Ed25519 and ML-DSA-65 (FIPS 204): the key,
 *   the secret and the signature are the Ed25519 part followed by the ML-DSA-65 part, and a signature
 *   is valid only if both parts verify. It stays secure as long as either algorithm holds.
 */
export type SigAlg = 'ed25519' | 'ed25519+ml-dsa-65';

/** Algorithms an identity id can be derived for. */
export type IdAlg = SigAlg;

/** The algorithm of signed objects and auth messages that carry no `alg` field. */
export const LEGACY_SIG_ALG: SigAlg = 'ed25519';
/** The only algorithm servers sign with and the only one accepted for server-signed objects. */
export const SERVER_SIG_ALG: SigAlg = 'ed25519+ml-dsa-65';
/** The algorithm player identities use. */
export const PLAYER_SIG_ALG: SigAlg = 'ed25519';

const ED_PK = 32;
const ED_SK = 32;
const ED_SIG = 64;
const MLDSA65_PK = 1952;
const MLDSA65_SEED = 32;
const MLDSA65_SIG = 3309;

/**
 * An ML-DSA-65 implementation (FIPS 204, pure mode, empty context). This module ships none, so that it
 * runs unchanged in browsers; Node installs one built on `node:crypto` (server `mldsa.ts`).
 */
export interface MlDsa65 {
  /** A fresh 32-byte seed and its 1952-byte public key. */
  keygen(): { seed: Uint8Array; publicKey: Uint8Array };
  publicKeyOf(seed: Uint8Array): Uint8Array;
  sign(seed: Uint8Array, msg: Uint8Array): Uint8Array;
  /** Must not throw on malformed input. */
  verify(sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array): boolean;
}

let mldsa: MlDsa65 | null = null;

/** Installs the ML-DSA-65 implementation that hybrid signing and verification use. */
export function installMlDsa65(impl: MlDsa65): void {
  mldsa = impl;
}

function requireMlDsa(): MlDsa65 {
  if (!mldsa) throw new Error('ML-DSA-65 is not available in this runtime');
  return mldsa;
}

interface AlgSpec {
  /** Public key length in bytes. */
  publicKeyBytes: number;
  /** Secret key length in bytes. */
  secretKeyBytes: number;
  /** Signature length in bytes. */
  sigBytes: number;
  /** Prefix of ids for this algorithm; `null` is the untagged legacy id format. */
  idTag: string | null;
  available: () => boolean;
  keygen: () => { sk: Uint8Array; pk: Uint8Array };
  publicKeyOf: (sk: Uint8Array) => Uint8Array;
  sign: (msg: Uint8Array, sk: Uint8Array) => Uint8Array;
  verify: (sig: Uint8Array, msg: Uint8Array, pk: Uint8Array) => boolean;
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

const ALGS: Readonly<Record<SigAlg, AlgSpec>> = {
  ed25519: {
    publicKeyBytes: ED_PK,
    secretKeyBytes: ED_SK,
    sigBytes: ED_SIG,
    idTag: null,
    available: () => true,
    keygen: () => {
      const { secretKey, publicKey } = ed.keygen();
      return { sk: secretKey, pk: publicKey };
    },
    publicKeyOf: (sk) => ed.getPublicKey(sk),
    sign: (msg, sk) => ed.sign(msg, sk),
    verify: (sig, msg, pk) => ed.verify(sig, msg, pk),
  },
  'ed25519+ml-dsa-65': {
    publicKeyBytes: ED_PK + MLDSA65_PK,
    secretKeyBytes: ED_SK + MLDSA65_SEED,
    sigBytes: ED_SIG + MLDSA65_SIG,
    idTag: 'h65',
    available: () => mldsa !== null,
    keygen: () => {
      const m = requireMlDsa().keygen();
      const e = ed.keygen();
      return { sk: concat(e.secretKey, m.seed), pk: concat(e.publicKey, m.publicKey) };
    },
    publicKeyOf: (sk) => concat(ed.getPublicKey(sk.subarray(0, ED_SK)), requireMlDsa().publicKeyOf(sk.subarray(ED_SK))),
    sign: (msg, sk) => concat(ed.sign(msg, sk.subarray(0, ED_SK)), requireMlDsa().sign(sk.subarray(ED_SK), msg)),
    verify: (sig, msg, pk) => {
      const m = mldsa;
      if (!m) return false;
      // Both halves must verify; evaluate both so the result does not depend on which one fails.
      const classical = ed.verify(sig.subarray(0, ED_SIG), msg, pk.subarray(0, ED_PK));
      const pq = m.verify(sig.subarray(ED_SIG), msg, pk.subarray(ED_PK));
      return classical && pq;
    },
  },
};

/** Maps an `alg` field to a known algorithm: absent means Ed25519, anything unknown is null. */
function resolveAlg(alg: unknown): SigAlg | null {
  if (alg === undefined) return LEGACY_SIG_ALG;
  return typeof alg === 'string' && Object.prototype.hasOwnProperty.call(ALGS, alg) ? (alg as SigAlg) : null;
}

/** True if this runtime can verify signatures of `alg` (absent counts as Ed25519). */
export function isSupportedSigAlg(alg: unknown): boolean {
  const a = resolveAlg(alg);
  return a !== null && ALGS[a].available();
}

export interface KeyPair {
  /** Secret key, hex: the Ed25519 seed (32 bytes), for hybrid keys followed by the ML-DSA-65 seed (32 bytes). Never leaves its owner. */
  secretKey: string;
  /** Public key, hex: Ed25519 (32 bytes), for hybrid keys followed by ML-DSA-65 (1952 bytes). */
  publicKey: string;
  /** Signature algorithm of the pair. Absent in identities stored before the field existed: Ed25519. */
  alg?: SigAlg;
}

/** A new key pair; Ed25519 (player identities) by default. */
export function generateKeyPair(alg: SigAlg = PLAYER_SIG_ALG): KeyPair {
  const { sk, pk } = ALGS[alg].keygen();
  return alg === LEGACY_SIG_ALG ? { secretKey: toHex(sk), publicKey: toHex(pk) } : { secretKey: toHex(sk), publicKey: toHex(pk), alg };
}

/** A new server identity (`SERVER_SIG_ALG`). Needs ML-DSA-65 (see `installMlDsa65`). */
export function generateServerKeyPair(): KeyPair {
  return generateKeyPair(SERVER_SIG_ALG);
}

export function publicKeyOf(secretKeyHex: string, alg: SigAlg = LEGACY_SIG_ALG): string {
  const spec = ALGS[alg];
  const sk = fromHex(secretKeyHex, spec.secretKeyBytes);
  if (!sk) throw new Error('invalid secret key');
  return toHex(spec.publicKeyOf(sk));
}

/**
 * Id derived from a public key. Used for both server ids and player ids.
 *
 * - Ed25519 (player ids): 16 base32 characters of
 *   `sha256(publicKey)`. This format is frozen; persisted ids and system ids depend on it.
 * - Any other algorithm: `<tag>.` followed by 32 base32 characters of
 *   `sha256("primacy2/id/<alg>\n" || publicKey)`. The tag and the dot make the algorithm visible and
 *   impossible to confuse with an Ed25519 id; the hash input is bound to the algorithm; 160 bits keep
 *   a second preimage out of reach of Grover's algorithm.
 */
export function idFromPublicKey(publicKeyHex: string, alg: unknown = LEGACY_SIG_ALG): string {
  const a = resolveAlg(alg);
  if (!a) throw new Error('unknown key algorithm');
  const spec = ALGS[a];
  const pk = fromHex(publicKeyHex, spec.publicKeyBytes);
  if (!pk) throw new Error('invalid public key');
  if (spec.idTag === null) return base32(sha256(pk).subarray(0, 10));
  const tag = enc.encode(`primacy2/id/${a}\n`);
  const input = new Uint8Array(tag.length + pk.length);
  input.set(tag);
  input.set(pk, tag.length);
  return spec.idTag + '.' + base32(sha256(input).subarray(0, 20));
}

const LEGACY_ID = /^[a-z2-7]{16}$/;
const TAGGED_ID = /^([a-z0-9]{1,8})\.[a-z2-7]{32}$/;

/** The algorithm an id belongs to, or null if the string is not an id. */
export function algOfId(id: unknown): IdAlg | null {
  if (typeof id !== 'string') return null;
  if (LEGACY_ID.test(id)) return LEGACY_SIG_ALG;
  const m = TAGGED_ID.exec(id);
  if (!m) return null;
  for (const [alg, spec] of Object.entries(ALGS) as [IdAlg, AlgSpec][]) if (spec.idTag === m[1]) return alg;
  return null;
}

export const isValidId = (id: unknown): id is string => algOfId(id) !== null;

/** True for `<server id>:<n>` with n of one to three digits. */
export function isValidSystemId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const i = id.lastIndexOf(':');
  return i > 0 && isValidId(id.slice(0, i)) && /^\d{1,3}$/.test(id.slice(i + 1));
}

export function randomNonce(bytes = 16): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return toHex(b);
}

export function sha256Hex(text: string): string {
  return toHex(sha256(enc.encode(text)));
}

/** Signature domains. A signature is only valid for the domain it was made in. */
export const Domain = {
  Descriptor: 'primacy2/descriptor/v1',
  Ticket: 'primacy2/ticket/v1',
  Auth: 'primacy2/auth/v1',
  Fed: 'primacy2/fed/v1',
  Ledger: 'primacy2/ledger/v1',
} as const;
export type Domain = (typeof Domain)[keyof typeof Domain];

export interface Signed<T> {
  body: T;
  /** Signer's public key, hex. */
  key: string;
  /** Signature, hex. */
  sig: string;
  /**
   * Signature algorithm. Absent in objects made before the field existed (persisted descriptors,
   * older peers); those are Ed25519. Peers that predate the field ignore it.
   */
  alg?: SigAlg;
}

/**
 * The signed bytes. Ed25519 keeps the original `domain \n payload` so that old signatures stay
 * valid; every other algorithm also binds its name into the message.
 */
const message = (domain: string, payload: string, alg: SigAlg): Uint8Array =>
  enc.encode(alg === LEGACY_SIG_ALG ? domain + '\n' + payload : domain + '\n' + alg + '\n' + payload);

export function signText(domain: Domain, text: string, secretKeyHex: string, alg: SigAlg = LEGACY_SIG_ALG): string {
  const a = resolveAlg(alg);
  if (!a) throw new Error('unsupported signature algorithm');
  const spec = ALGS[a];
  const sk = fromHex(secretKeyHex, spec.secretKeyBytes);
  if (!sk) throw new Error('invalid secret key');
  return toHex(spec.sign(message(domain, text, a), sk));
}

/**
 * Verifies with the algorithm named by `alg`; an absent `alg` is Ed25519, an unknown one (or the
 * hybrid one where ML-DSA-65 is not installed) fails. Never throws; malformed keys or signatures simply fail verification.
 */
export function verifyText(domain: Domain, text: string, sigHex: unknown, publicKeyHex: unknown, alg?: unknown): boolean {
  const a = resolveAlg(alg);
  if (!a) return false;
  const spec = ALGS[a];
  if (!spec.available()) return false;
  const sig = fromHex(sigHex, spec.sigBytes);
  const pk = fromHex(publicKeyHex, spec.publicKeyBytes);
  if (!sig || !pk) return false;
  try {
    return spec.verify(sig, message(domain, text, a), pk);
  } catch {
    return false;
  }
}

export function signBody<T>(domain: Domain, body: T, keys: KeyPair): Signed<T> {
  const alg: SigAlg = keys.alg ?? LEGACY_SIG_ALG;
  return { body, key: keys.publicKey, sig: signText(domain, canonicalJson(body), keys.secretKey, alg), alg };
}

/** Checks shape and signature only. Callers must still check what the body claims. */
export function verifySigned<T>(domain: Domain, signed: unknown): signed is Signed<T> {
  if (!signed || typeof signed !== 'object') return false;
  const s = signed as Partial<Signed<unknown>>;
  if (typeof s.key !== 'string' || typeof s.sig !== 'string' || s.body === undefined || s.body === null) return false;
  let text: string;
  try {
    text = canonicalJson(s.body);
  } catch {
    return false;
  }
  return verifyText(domain, text, s.sig, s.key, s.alg);
}

/**
 * Id of the signer of an object that passed `verifySigned`, derived for the algorithm it was signed
 * with. Compare it with the id the body claims; null if the key does not fit the algorithm.
 */
export function signerId(signed: Signed<unknown>): string | null {
  try {
    return idFromPublicKey(signed.key, signed.alg);
  } catch {
    return null;
  }
}
