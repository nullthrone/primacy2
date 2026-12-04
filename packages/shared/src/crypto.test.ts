import { describe, expect, it } from 'vitest';
import {
  algOfId,
  Domain,
  generateKeyPair,
  idFromPublicKey,
  isSupportedSigAlg,
  isValidId,
  isValidSystemId,
  publicKeyOf,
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

/** A syntactically valid public key for the reserved hybrid algorithm (Ed25519 32 bytes + ML-DSA-65 1952 bytes). */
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

  it('rejects unknown, reserved and malformed algorithms', () => {
    for (const alg of ['rsa', 'ED25519', '', 'ed25519+ml-dsa-65', 'ml-dsa-65', 'toString', '__proto__', 1, null, {}, ['ed25519']]) {
      expect(verifySigned(Domain.Fed, { ...signed, alg }), String(alg)).toBe(false);
      expect(isSupportedSigAlg(alg), String(alg)).toBe(false);
    }
    expect(isSupportedSigAlg(undefined)).toBe(true);
    expect(isSupportedSigAlg('ed25519')).toBe(true);
  });
  it('rejects an auth signature claimed under another algorithm', () => {
    const sig = signText(Domain.Auth, 'm', keys.secretKey);
    expect(verifyText(Domain.Auth, 'm', sig, keys.publicKey, 'ed25519+ml-dsa-65')).toBe(false);
    expect(verifyText(Domain.Auth, 'm', sig, keys.publicKey, 'nope')).toBe(false);
  });
  it('refuses to sign with an unsupported algorithm', () => {
    expect(() => signText(Domain.Auth, 'm', keys.secretKey, 'ml-dsa-65' as never)).toThrow();
  });
});

describe('algorithm-tagged ids', () => {
  it('the reserved hybrid algorithm gets a tagged id that cannot be read as Ed25519', () => {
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
