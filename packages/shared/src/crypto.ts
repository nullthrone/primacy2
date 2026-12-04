/**
 * Identity and signatures. Works unchanged in browsers and Node.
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
 * Signature algorithms this build can sign and verify. Ed25519 is the only one today; a hybrid
 * Ed25519 + ML-DSA-65 algorithm for server identities is planned (see `IdAlg`).
 */
export type SigAlg = 'ed25519';

/**
 * Algorithms an identity id can be derived for. `ed25519+ml-dsa-65` is reserved for the planned
 * hybrid server identity: its id format is fixed so that it can never collide with or be read as an
 * Ed25519 id, but nothing signs or verifies it yet, so every object that claims it is rejected.
 */
export type IdAlg = SigAlg | 'ed25519+ml-dsa-65';

/** The algorithm of signed objects and auth messages that carry no `alg` field. */
export const LEGACY_SIG_ALG: SigAlg = 'ed25519';

interface AlgSpec {
  /** Public key length in bytes. */
  publicKeyBytes: number;
  /** Prefix of ids for this algorithm; `null` is the untagged legacy id format. */
  idTag: string | null;
  /** Signature length in bytes; absent for reserved algorithms that cannot be verified yet. */
  sigBytes?: number;
  verify?: (sig: Uint8Array, msg: Uint8Array, pk: Uint8Array) => boolean;
}

const ALGS: Readonly<Record<IdAlg, AlgSpec>> = {
  ed25519: { publicKeyBytes: 32, idTag: null, sigBytes: 64, verify: (sig, msg, pk) => ed.verify(sig, msg, pk) },
  // Ed25519 public key (32 bytes) followed by the ML-DSA-65 public key (1952 bytes, FIPS 204).
  'ed25519+ml-dsa-65': { publicKeyBytes: 32 + 1952, idTag: 'h65' },
};

/** Maps an `alg` field to a known algorithm: absent means Ed25519, anything unknown is null. */
function resolveAlg(alg: unknown): IdAlg | null {
  if (alg === undefined) return LEGACY_SIG_ALG;
  return typeof alg === 'string' && Object.prototype.hasOwnProperty.call(ALGS, alg) ? (alg as IdAlg) : null;
}

/** True if this build can verify signatures of `alg` (absent counts as Ed25519). */
export function isSupportedSigAlg(alg: unknown): boolean {
  const a = resolveAlg(alg);
  return a !== null && ALGS[a].verify !== undefined;
}

export interface KeyPair {
  /** 32-byte Ed25519 seed, hex. Never leaves its owner. */
  secretKey: string;
  /** 32-byte Ed25519 public key, hex. */
  publicKey: string;
  /** Signature algorithm of the pair. Absent in identities stored before the field existed: Ed25519. */
  alg?: SigAlg;
}

export function generateKeyPair(): KeyPair {
  const { secretKey, publicKey } = ed.keygen();
  return { secretKey: toHex(secretKey), publicKey: toHex(publicKey) };
}

export function publicKeyOf(secretKeyHex: string): string {
  const sk = fromHex(secretKeyHex, 32);
  if (!sk) throw new Error('invalid secret key');
  return toHex(ed.getPublicKey(sk));
}

/**
 * Id derived from a public key. Used for both server ids and player ids.
 *
 * - Ed25519 (the default, and every id that exists today): 16 base32 characters of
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
const message = (domain: string, payload: string, alg: IdAlg): Uint8Array =>
  enc.encode(alg === LEGACY_SIG_ALG ? domain + '\n' + payload : domain + '\n' + alg + '\n' + payload);

export function signText(domain: Domain, text: string, secretKeyHex: string, alg: SigAlg = LEGACY_SIG_ALG): string {
  if (alg !== 'ed25519') throw new Error('unsupported signature algorithm');
  const sk = fromHex(secretKeyHex, 32);
  if (!sk) throw new Error('invalid secret key');
  return toHex(ed.sign(message(domain, text, alg), sk));
}

/**
 * Verifies with the algorithm named by `alg`; an absent `alg` is Ed25519, an unknown or reserved
 * one fails. Never throws; malformed keys or signatures simply fail verification.
 */
export function verifyText(domain: Domain, text: string, sigHex: unknown, publicKeyHex: unknown, alg?: unknown): boolean {
  const a = resolveAlg(alg);
  if (!a) return false;
  const spec = ALGS[a];
  if (!spec.verify || spec.sigBytes === undefined) return false;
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
  const alg = keys.alg ?? LEGACY_SIG_ALG;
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
