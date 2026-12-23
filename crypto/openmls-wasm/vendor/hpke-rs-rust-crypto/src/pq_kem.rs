//! Post-quantum KEM implementation using RustCrypto `x-wing`.
//!
//! Narrowed exclusively to `KemAlgorithm::XWingDraft06` (hybrid ML-KEM-768 +
//! X25519) for Pillowfort's MLS ciphersuite `0x0020`.

use alloc::vec::Vec;

use hpke_rs_crypto::{error::Error, types::KemAlgorithm};
use x_wing::{Decapsulate, Decapsulator, Encapsulate, Generate, KeyExport, TryKeyInit};
use zeroize::Zeroize;

use crate::HpkeRustCryptoPrng;

/// Generate an X-Wing key pair. Returns `(encapsulation_key, decapsulation_key)`.
pub(crate) fn kem_key_gen(
    alg: KemAlgorithm,
    prng: &mut HpkeRustCryptoPrng,
) -> Result<(Vec<u8>, Vec<u8>), Error> {
    match alg {
        KemAlgorithm::XWingDraft06 => {
            let dk = x_wing::DecapsulationKey::generate_from_rng(prng);
            let ek = dk.encapsulation_key();
            Ok((ek.to_bytes().as_slice().to_vec(), dk.as_bytes().to_vec()))
        }
        _ => Err(Error::UnsupportedKemOperation),
    }
}

/// Deterministic X-Wing key generation from a 32-byte seed.
/// Returns `(encapsulation_key, decapsulation_key)`.
pub(crate) fn kem_key_gen_derand(
    alg: KemAlgorithm,
    seed: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), Error> {
    match alg {
        KemAlgorithm::XWingDraft06 => {
            let mut seed_arr: [u8; 32] = seed.try_into().map_err(|_| Error::KemInvalidSecretKey)?;
            let dk = x_wing::DecapsulationKey::from(seed_arr);
            seed_arr.zeroize();
            let ek = dk.encapsulation_key();
            Ok((ek.to_bytes().as_slice().to_vec(), dk.as_bytes().to_vec()))
        }
        _ => Err(Error::UnsupportedKemOperation),
    }
}

/// X-Wing KEM encapsulation. Returns `(shared_secret, ciphertext)`.
pub(crate) fn kem_encaps(
    alg: KemAlgorithm,
    pk_r: &[u8],
    prng: &mut HpkeRustCryptoPrng,
) -> Result<(Vec<u8>, Vec<u8>), Error> {
    match alg {
        KemAlgorithm::XWingDraft06 => {
            let ek = x_wing::EncapsulationKey::new_from_slice(pk_r)
                .map_err(|_| Error::KemInvalidPublicKey)?;
            let (ct, ss) = ek.encapsulate_with_rng(prng);
            Ok((ss.as_slice().to_vec(), ct.as_slice().to_vec()))
        }
        _ => Err(Error::UnsupportedKemOperation),
    }
}

/// X-Wing KEM decapsulation. Returns the shared secret.
pub(crate) fn kem_decaps(alg: KemAlgorithm, ct: &[u8], sk_r: &[u8]) -> Result<Vec<u8>, Error> {
    match alg {
        KemAlgorithm::XWingDraft06 => {
            let mut seed_arr: [u8; 32] = sk_r.try_into().map_err(|_| Error::KemInvalidSecretKey)?;
            let dk = x_wing::DecapsulationKey::from(seed_arr);
            seed_arr.zeroize();
            let ct = x_wing::Ciphertext::try_from(ct).map_err(|_| Error::KemInvalidCiphertext)?;
            let ss = dk.decapsulate(&ct);
            Ok(ss.as_slice().to_vec())
        }
        _ => Err(Error::UnsupportedKemOperation),
    }
}
