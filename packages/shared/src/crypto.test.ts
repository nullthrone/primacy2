import { describe, expect, it, vi } from 'vitest';
import {
  algOfId,
  Domain,
  generateKeyPair,
  generateServerKeyPair,
  idFromPublicKey,
  isSupportedSigAlg,
  isValidId,
  isValidSystemId,
  publicKeyOf,
  SERVER_SIG_ALG,
  signBody,
  signerId,
  signText,
  toHex,
  verifySigned,
  verifyText,
  type Signed,
} from './crypto.ts';

/**
 * Made by the code before `alg` existed (Ed25519 seed `sha256Hex('primacy2/test/legacy-fixture')`).
 * Frozen: persisted descriptors and older peers produce exactly this shape, and it must keep verifying.
 */
const LEGACY = {
  secretKey: '50d556df2bac7fa9f6b8d01006639ad1592178d2b8c768301f98978d27bc09cb',
  id: 'k5k35yukrm3zkzaa',
  signed: {
    body: { hello: 'world', n: 1 },
    key: 'd62f636012cf2595c7f16ee2b967cacddd5e2b0bef9b489d9319ce526cc28b08',
    sig: '6f6f17c6b1a252fcc2797d659112f1472e685830de4ac696aaa055444a32af0450e551cc3d9902df41d75295ab6053c66a2b1c549a08f38461a20a9274671e08',
  },
  /** `signText(Domain.Auth, 'abcdefghijklmnop:00', secretKey)` from the same code. */
  authSig:
    '1ded09fd1251d3b941da052a66ff6db630418dd46e97f62ed1e1e1c4ddbc3e6f72689bf23177f9a02a076c5ce2de37b4c0efd803f453f76db1be53a59b89e90c',
};

/** A syntactically valid (not a real) public key for the hybrid algorithm (Ed25519 32 bytes + ML-DSA-65 1952 bytes). */
const HYBRID_KEY = toHex(new Uint8Array(32 + 1952).map((_, i) => (i * 7 + 3) & 255));

describe('legacy (pre-alg) format', () => {
  it('a frozen Ed25519 object without alg still verifies', () => {
    expect(verifySigned(Domain.Fed, LEGACY.signed)).toBe(true);
    expect(verifySigned(Domain.Ticket, LEGACY.signed)).toBe(false);
    expect(verifySigned(Domain.Fed, { ...LEGACY.signed, body: { hello: 'world', n: 2 } })).toBe(false);
  });
  it('a frozen auth signature still verifies with and without alg', () => {
    expect(verifyText(Domain.Auth, 'abcdefghijklmnop:00', LEGACY.authSig, LEGACY.signed.key)).toBe(true);
    expect(verifyText(Domain.Auth, 'abcdefghijklmnop:00', LEGACY.authSig, LEGACY.signed.key, 'ed25519')).toBe(true);
  });
  it('the Ed25519 id format is unchanged', () => {
    expect(publicKeyOf(LEGACY.secretKey)).toBe(LEGACY.signed.key);
    expect(idFromPublicKey(LEGACY.signed.key)).toBe(LEGACY.id);
    expect(idFromPublicKey(LEGACY.signed.key, 'ed25519')).toBe(LEGACY.id);
    expect(signerId(LEGACY.signed)).toBe(LEGACY.id);
    expect(algOfId(LEGACY.id)).toBe('ed25519');
  });
  it('Ed25519 signatures are byte-identical to the old ones', () => {
    const keys = { secretKey: LEGACY.secretKey, publicKey: LEGACY.signed.key };
    expect(signBody(Domain.Fed, LEGACY.signed.body, keys).sig).toBe(LEGACY.signed.sig);
    expect(signText(Domain.Auth, 'abcdefghijklmnop:00', LEGACY.secretKey)).toBe(LEGACY.authSig);
  });
});

describe('new format', () => {
  it('signed objects carry alg and round-trip', () => {
    const keys = generateKeyPair();
    const signed = signBody(Domain.Descriptor, { a: [1, 2], b: 'x' }, keys);
    expect(signed.alg).toBe('ed25519');
    expect(verifySigned(Domain.Descriptor, JSON.parse(JSON.stringify(signed)))).toBe(true);
    expect(signerId(signed)).toBe(idFromPublicKey(keys.publicKey));
  });
  it('an explicit alg on the key pair is used', () => {
    const keys = { ...generateKeyPair(), alg: 'ed25519' as const };
    expect(verifySigned(Domain.Fed, signBody(Domain.Fed, { x: 1 }, keys))).toBe(true);
  });
});

describe('algorithm dispatch', () => {
  const keys = generateKeyPair();
  const signed = signBody(Domain.Fed, { op: 'x' }, keys);

  it('rejects unknown and malformed algorithms', () => {
    for (const alg of ['rsa', 'ED25519', '', 'ml-dsa-65', 'toString', '__proto__', 1, null, {}, ['ed25519']]) {
      expect(verifySigned(Domain.Fed, { ...signed, alg }), String(alg)).toBe(false);
      expect(isSupportedSigAlg(alg), String(alg)).toBe(false);
    }
    expect(isSupportedSigAlg(undefined)).toBe(true);
    expect(isSupportedSigAlg('ed25519')).toBe(true);
    expect(isSupportedSigAlg('ed25519+ml-dsa-65')).toBe(true);
  });
  it('rejects a signature claimed under another algorithm', () => {
    expect(verifySigned(Domain.Fed, { ...signed, alg: 'ed25519+ml-dsa-65' })).toBe(false);
    const sig = signText(Domain.Auth, 'm', keys.secretKey);
    expect(verifyText(Domain.Auth, 'm', sig, keys.publicKey, 'ed25519+ml-dsa-65')).toBe(false);
    expect(verifyText(Domain.Auth, 'm', sig, keys.publicKey, 'nope')).toBe(false);
  });
  it('refuses to sign with an unsupported algorithm', () => {
    expect(() => signText(Domain.Auth, 'm', keys.secretKey, 'ml-dsa-65' as never)).toThrow();
  });
});

describe('hybrid Ed25519 + ML-DSA-65', () => {
  const keys = generateServerKeyPair();
  const signed = signBody(Domain.Descriptor, { a: [1, 2], b: 'x' }, keys);
  /** Flips one bit of the hex signature at byte `at`. */
  const flip = (sig: string, at: number): string => sig.slice(0, at * 2) + ((parseInt(sig.slice(at * 2, at * 2 + 2), 16) ^ 1).toString(16).padStart(2, '0')) + sig.slice(at * 2 + 2);

  it('has the documented sizes and a tagged id', () => {
    expect(keys.alg).toBe(SERVER_SIG_ALG);
    expect(keys.secretKey).toHaveLength((32 + 32) * 2);
    expect(keys.publicKey).toHaveLength((32 + 1952) * 2);
    expect(signed.sig).toHaveLength((64 + 3309) * 2);
    expect(signed.alg).toBe('ed25519+ml-dsa-65');
    expect(signerId(signed)).toBe(idFromPublicKey(keys.publicKey, SERVER_SIG_ALG));
    expect(signerId(signed)).toMatch(/^h65\.[a-z2-7]{32}$/);
    expect(publicKeyOf(keys.secretKey, SERVER_SIG_ALG)).toBe(keys.publicKey);
  });
  it('verifies, also after a JSON round trip', () => {
    expect(verifySigned(Domain.Descriptor, signed)).toBe(true);
    expect(verifySigned(Domain.Descriptor, JSON.parse(JSON.stringify(signed)))).toBe(true);
  });
  it('binds domain, body and algorithm', () => {
    expect(verifySigned(Domain.Ticket, signed)).toBe(false);
    expect(verifySigned(Domain.Descriptor, { ...signed, body: { a: [1, 2], b: 'y' } })).toBe(false);
    const { alg: _alg, ...withoutAlg } = signed;
    expect(verifySigned(Domain.Descriptor, withoutAlg)).toBe(false);
  });
  it('fails when either half is broken', () => {
    expect(verifySigned(Domain.Descriptor, { ...signed, sig: flip(signed.sig, 3) })).toBe(false); // Ed25519 half
    expect(verifySigned(Domain.Descriptor, { ...signed, sig: flip(signed.sig, 64 + 100) })).toBe(false); // ML-DSA-65 half
    expect(verifySigned(Domain.Descriptor, { ...signed, sig: signed.sig.slice(0, -2) })).toBe(false);
  });
  it('fails when either half of the key belongs to someone else', () => {
    const other = generateServerKeyPair();
    const edSwapped = other.publicKey.slice(0, 64) + keys.publicKey.slice(64);
    const pqSwapped = keys.publicKey.slice(0, 64) + other.publicKey.slice(64);
    expect(verifySigned(Domain.Descriptor, { ...signed, key: edSwapped })).toBe(false);
    expect(verifySigned(Domain.Descriptor, { ...signed, key: pqSwapped })).toBe(false);
  });
  it('a signature made by the Ed25519 half alone does not pass as hybrid', () => {
    const edOnly = { secretKey: keys.secretKey.slice(0, 64), publicKey: keys.publicKey.slice(0, 64) };
    const classic = signBody(Domain.Descriptor, signed.body, edOnly);
    expect(verifySigned(Domain.Descriptor, { ...classic, key: keys.publicKey, alg: SERVER_SIG_ALG })).toBe(false);
  });
  it('the ML-DSA-65 half is deterministic in its seed', () => {
    expect(publicKeyOf(keys.secretKey, SERVER_SIG_ALG)).toBe(publicKeyOf(keys.secretKey, SERVER_SIG_ALG));
    expect(() => publicKeyOf(keys.secretKey.slice(0, 64), SERVER_SIG_ALG)).toThrow();
  });
});

describe('algorithm-tagged ids', () => {
  it('the hybrid algorithm gets a tagged id that cannot be read as Ed25519', () => {
    const id = idFromPublicKey(HYBRID_KEY, 'ed25519+ml-dsa-65');
    expect(id).toMatch(/^h65\.[a-z2-7]{32}$/);
    expect(algOfId(id)).toBe('ed25519+ml-dsa-65');
    expect(isValidId(id)).toBe(true);
    expect(isValidSystemId(`${id}:12`)).toBe(true);
    // The Ed25519 half alone yields a legacy id, never the tagged one.
    expect(idFromPublicKey(HYBRID_KEY.slice(0, 64))).not.toBe(id);
    expect(algOfId(idFromPublicKey(HYBRID_KEY.slice(0, 64)))).toBe('ed25519');
  });
  it('a key only derives an id under the algorithm it fits', () => {
    expect(() => idFromPublicKey(HYBRID_KEY)).toThrow();
    expect(() => idFromPublicKey(LEGACY.signed.key, 'ed25519+ml-dsa-65')).toThrow();
    expect(() => idFromPublicKey(LEGACY.signed.key, 'rsa')).toThrow();
    expect(signerId({ ...LEGACY.signed, alg: 'ed25519+ml-dsa-65' } as unknown as Signed<unknown>)).toBeNull();
  });
  it('rejects ids with unknown tags or wrong shapes', () => {
    for (const id of ['x99.' + 'a'.repeat(32), 'h65.' + 'a'.repeat(16), 'h65' + 'a'.repeat(32), 'A'.repeat(16), 'a'.repeat(15), 1, null]) {
      expect(isValidId(id), String(id)).toBe(false);
      expect(algOfId(id)).toBeNull();
    }
    for (const sys of [`${LEGACY.id}:1234`, `${LEGACY.id}:`, ':1', `${LEGACY.id}`, `x99.${'a'.repeat(32)}:1`]) {
      expect(isValidSystemId(sys), sys).toBe(false);
    }
    expect(isValidSystemId(`${LEGACY.id}:0`)).toBe(true);
  });
});

describe('without an ML-DSA-65 implementation (browsers)', () => {
  it('Ed25519 still works, the hybrid algorithm fails closed', async () => {
    const hybrid = generateServerKeyPair();
    const signed = signBody(Domain.Descriptor, { x: 1 }, hybrid);
    vi.resetModules();
    const bare = await import('./crypto.ts');
    expect(bare.isSupportedSigAlg('ed25519+ml-dsa-65')).toBe(false);
    expect(bare.verifySigned(bare.Domain.Descriptor, signed)).toBe(false);
    expect(() => bare.generateServerKeyPair()).toThrow();
    expect(() => bare.signText(bare.Domain.Auth, 'm', hybrid.secretKey, 'ed25519+ml-dsa-65')).toThrow();
    // Ids are hashes only, so they need no ML-DSA.
    expect(bare.idFromPublicKey(hybrid.publicKey, 'ed25519+ml-dsa-65')).toBe(idFromPublicKey(hybrid.publicKey, 'ed25519+ml-dsa-65'));
    const player = bare.generateKeyPair();
    expect(bare.verifySigned(bare.Domain.Auth, bare.signBody(bare.Domain.Auth, { y: 2 }, player))).toBe(true);
  });
});
