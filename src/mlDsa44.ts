import { sha384 } from "@noble/hashes/sha2.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { canonicalBase64UrlByteLength } from "./protocolV4";
import { fromBase64Url, toBase64Url } from "./roomAuth";

export const ML_DSA_44_SEED_BYTES = 32;
export const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
export const ML_DSA_44_SIGNATURE_BYTES = 2420;
export const ML_DSA_44_HOST_PIN_DIGEST_BYTES = 48;

const HOST_PIN_DIGEST_DOMAIN_V4 = new TextEncoder().encode("pillowfort:secure-host-pin:v4\0");

export function mlDsa44PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.byteLength !== ML_DSA_44_SEED_BYTES) {
    throw new TypeError(`ML-DSA-44 seed must be exactly ${ML_DSA_44_SEED_BYTES} bytes`);
  }
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  secretKey.fill(0);
  if (publicKey.byteLength !== ML_DSA_44_PUBLIC_KEY_BYTES) {
    publicKey.fill(0);
    throw new Error("ML-DSA-44 keygen returned an unexpected public key length");
  }
  return publicKey;
}

export function mlDsa44SignWithSeed(message: Uint8Array, seed: Uint8Array): Uint8Array {
  if (!(message instanceof Uint8Array)) {
    throw new TypeError("ML-DSA-44 message must be a Uint8Array");
  }
  if (!(seed instanceof Uint8Array) || seed.byteLength !== ML_DSA_44_SEED_BYTES) {
    throw new TypeError(`ML-DSA-44 seed must be exactly ${ML_DSA_44_SEED_BYTES} bytes`);
  }
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  try {
    // FIPS 204 Section 5.2 deterministic ML-DSA-44 signing (`rnd = 0^32`)
    // preserves byte-exact idempotent retries of setup/join `memberBinding`
    // proofs across socket drops and cold restarts without caching secrets.
    const signature = ml_dsa44.sign(message, secretKey, { extraEntropy: false });
    if (signature.byteLength !== ML_DSA_44_SIGNATURE_BYTES) {
      signature.fill(0);
      throw new Error("ML-DSA-44 signer returned an unexpected signature length");
    }
    return signature;
  } finally {
    secretKey.fill(0);
    publicKey.fill(0);
  }
}

export function mlDsa44Verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (
    !(signature instanceof Uint8Array) ||
    signature.byteLength !== ML_DSA_44_SIGNATURE_BYTES ||
    !(message instanceof Uint8Array) ||
    !(publicKey instanceof Uint8Array) ||
    publicKey.byteLength !== ML_DSA_44_PUBLIC_KEY_BYTES
  ) {
    return false;
  }
  try {
    return ml_dsa44.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/**
 * Compact 48-byte (64-char base64url) SHA-384 fingerprint of an ML-DSA-44
 * public key for invitation URL host pins (`#host=<roomInstance>.<deviceId>.<digest>`).
 * Synchronous so URL export stays sync while preserving 192-bit PQ collision resistance.
 */
export function signaturePublicKeyHostPinDigest(signaturePublicKey: string | Uint8Array): string {
  let keyBytes: Uint8Array | null = null;
  let shouldZero = false;
  if (typeof signaturePublicKey === "string") {
    if (canonicalBase64UrlByteLength(signaturePublicKey) !== ML_DSA_44_PUBLIC_KEY_BYTES) {
      throw new TypeError("invalid ML-DSA-44 signature public key");
    }
    keyBytes = fromBase64Url(signaturePublicKey, ML_DSA_44_PUBLIC_KEY_BYTES);
    shouldZero = true;
  } else if (
    signaturePublicKey instanceof Uint8Array &&
    signaturePublicKey.byteLength === ML_DSA_44_PUBLIC_KEY_BYTES
  ) {
    keyBytes = signaturePublicKey;
  }
  if (!keyBytes) throw new TypeError("invalid ML-DSA-44 signature public key");
  const input = new Uint8Array(HOST_PIN_DIGEST_DOMAIN_V4.byteLength + keyBytes.byteLength);
  input.set(HOST_PIN_DIGEST_DOMAIN_V4, 0);
  input.set(keyBytes, HOST_PIN_DIGEST_DOMAIN_V4.byteLength);
  try {
    return toBase64Url(sha384(input));
  } finally {
    input.fill(0);
    if (shouldZero) keyBytes.fill(0);
  }
}
