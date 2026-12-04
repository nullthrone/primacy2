/**
 * ML-DSA-65 (FIPS 204) for the hybrid server signature, built on `node:crypto` (Node.js 24.6 or
 * newer). Importing this module installs it into `@primacy2/shared`; the browser build never imports it.
 *
 * Keys cross the boundary as raw bytes: the 32-byte seed and the 1952-byte public key. They are
 * wrapped in the fixed DER prefixes of the seed-only PKCS #8 and the SPKI encoding, which every Node.js
 * version with ML-DSA reads.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { installMlDsa65, type MlDsa65 } from '@primacy2/shared';

const PKCS8_SEED_PREFIX = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');
const SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const SEED_BYTES = 32;
const PUBLIC_KEY_BYTES = 1952;

const privateKeyOf = (seed: Uint8Array): KeyObject => {
  if (seed.length !== SEED_BYTES) throw new Error('invalid ML-DSA-65 seed');
  return createPrivateKey({ key: Buffer.concat([PKCS8_SEED_PREFIX, seed]), format: 'der', type: 'pkcs8' });
};

const rawPublicKey = (key: KeyObject): Uint8Array => {
  const der = key.export({ format: 'der', type: 'spki' });
  if (der.length !== SPKI_PREFIX.length + PUBLIC_KEY_BYTES || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error('unexpected ML-DSA-65 public key encoding');
  }
  return new Uint8Array(der.subarray(SPKI_PREFIX.length));
};

const rawSeed = (key: KeyObject): Uint8Array => {
  const der = key.export({ format: 'der', type: 'pkcs8' });
  if (der.length !== PKCS8_SEED_PREFIX.length + SEED_BYTES || !der.subarray(0, PKCS8_SEED_PREFIX.length).equals(PKCS8_SEED_PREFIX)) {
    throw new Error('unexpected ML-DSA-65 private key encoding');
  }
  return new Uint8Array(der.subarray(PKCS8_SEED_PREFIX.length));
};

export const nodeMlDsa65: MlDsa65 = {
  keygen() {
    const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65');
    return { seed: rawSeed(privateKey), publicKey: rawPublicKey(publicKey) };
  },
  publicKeyOf(seed) {
    return rawPublicKey(createPublicKey(privateKeyOf(seed)));
  },
  sign(seed, msg) {
    return new Uint8Array(sign(null, msg, privateKeyOf(seed)));
  },
  verify(sig, msg, publicKey) {
    if (publicKey.length !== PUBLIC_KEY_BYTES) return false;
    try {
      const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' });
      return verify(null, msg, key, sig);
    } catch {
      return false;
    }
  },
};

installMlDsa65(nodeMlDsa65);
