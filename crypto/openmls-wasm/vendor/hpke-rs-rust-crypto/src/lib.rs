//! Pillowfort's pinned RustCrypto HPKE backend narrowed to PQ suite `0x0020`:
//! X-Wing (`ML-KEM-768 + X25519`), `HKDF-SHA384`, and `ChaCha20-Poly1305`.
#![cfg_attr(not(test), no_std)]

extern crate alloc;

use alloc::{string::String, vec::Vec};
use core::fmt::Display;
use rand::{rngs::SysRng, Rng};
use rand_core::SeedableRng;

use hpke_rs_crypto::{
    error::Error,
    types::{
        AeadAlgorithm, KdfAlgorithm, KemAlgorithm, SingleStageKdfAlgorithm, TwoStageKdfAlgorithm,
    },
    HpkeCrypto, HpkeDefaultPrng,
};

mod aead;
mod hkdf;
#[cfg(feature = "experimental")]
mod pq_kem;
use crate::aead::*;
use crate::hkdf::*;

/// The Rust Crypto HPKE Provider
#[derive(Debug)]
pub struct HpkeRustCrypto {}

/// The PRNG for the Rust Crypto Provider.
pub struct HpkeRustCryptoPrng {
    rng: rand_chacha::ChaCha20Rng,
}

impl HpkeDefaultPrng for HpkeRustCrypto {
    fn try_prng() -> Result<Self::HpkePrng, Error> {
        let rng = rand_chacha::ChaCha20Rng::try_from_rng(&mut SysRng)
            .map_err(|_| Error::InsufficientRandomness)?;
        Ok(HpkeRustCryptoPrng { rng })
    }
}

impl HpkeCrypto for HpkeRustCrypto {
    fn name() -> String {
        "RustCrypto".into()
    }

    fn kdf_extract(alg: TwoStageKdfAlgorithm, salt: &[u8], ikm: &[u8]) -> Result<Vec<u8>, Error> {
        match alg {
            TwoStageKdfAlgorithm::HkdfSha384 => Ok(sha384_extract(salt, ikm)),
            _ => Err(Error::UnknownKdfAlgorithm),
        }
    }

    fn kdf_expand(
        alg: TwoStageKdfAlgorithm,
        prk: &[u8],
        info: &[u8],
        output_size: usize,
    ) -> Result<Vec<u8>, Error> {
        match alg {
            TwoStageKdfAlgorithm::HkdfSha384 => sha384_expand(prk, info, output_size),
            _ => Err(Error::UnknownKdfAlgorithm),
        }
    }

    fn kdf_derive(_alg: SingleStageKdfAlgorithm, _ikm: &[u8], _l: usize) -> Result<Vec<u8>, Error> {
        Err(Error::UnknownKdfAlgorithm)
    }

    fn dh(_alg: KemAlgorithm, _pk: &[u8], _sk: &[u8]) -> Result<Vec<u8>, Error> {
        Err(Error::UnknownKemAlgorithm)
    }

    fn kem_key_gen_derand(alg: KemAlgorithm, seed: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Error> {
        #[cfg(feature = "experimental")]
        return pq_kem::kem_key_gen_derand(alg, seed);

        #[cfg(not(feature = "experimental"))]
        {
            let _ = (alg, seed);
            Err(Error::UnsupportedKemOperation)
        }
    }

    fn kem_encaps(
        alg: KemAlgorithm,
        pk_r: &[u8],
        prng: &mut Self::HpkePrng,
    ) -> Result<(Vec<u8>, Vec<u8>), Error> {
        #[cfg(feature = "experimental")]
        return pq_kem::kem_encaps(alg, pk_r, prng);

        #[cfg(not(feature = "experimental"))]
        {
            let _ = (alg, pk_r, prng);
            Err(Error::UnsupportedKemOperation)
        }
    }

    fn kem_encaps_derand(
        _alg: KemAlgorithm,
        _pk_r: &[u8],
        _randomness: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), Error> {
        // Not implemented; `hpke-rs` falls back to `kem_encaps`.
        Err(Error::UnsupportedKemOperation)
    }

    fn kem_decaps(alg: KemAlgorithm, ct: &[u8], sk_r: &[u8]) -> Result<Vec<u8>, Error> {
        #[cfg(feature = "experimental")]
        return pq_kem::kem_decaps(alg, ct, sk_r);

        #[cfg(not(feature = "experimental"))]
        {
            let _ = (alg, ct, sk_r);
            Err(Error::UnsupportedKemOperation)
        }
    }

    fn secret_to_public(_alg: KemAlgorithm, _sk: &[u8]) -> Result<Vec<u8>, Error> {
        Err(Error::UnsupportedKemOperation)
    }

    fn kem_key_gen(
        alg: KemAlgorithm,
        prng: &mut Self::HpkePrng,
    ) -> Result<(Vec<u8>, Vec<u8>), Error> {
        #[cfg(feature = "experimental")]
        if alg == KemAlgorithm::XWingDraft06 {
            return pq_kem::kem_key_gen(alg, prng);
        }
        let _ = (alg, prng);
        Err(Error::UnknownKemAlgorithm)
    }

    fn dh_validate_sk(_alg: KemAlgorithm, _sk: &[u8]) -> Result<Vec<u8>, Error> {
        Err(Error::UnknownKemAlgorithm)
    }

    fn aead_seal(
        alg: AeadAlgorithm,
        key: &[u8],
        nonce: &[u8],
        aad: &[u8],
        msg: &[u8],
    ) -> Result<Vec<u8>, Error> {
        match alg {
            AeadAlgorithm::ChaCha20Poly1305 => chacha_seal(key, nonce, aad, msg),
            _ => Err(Error::UnknownAeadAlgorithm),
        }
    }

    fn aead_open(
        alg: AeadAlgorithm,
        key: &[u8],
        nonce: &[u8],
        aad: &[u8],
        msg: &[u8],
    ) -> Result<Vec<u8>, Error> {
        match alg {
            AeadAlgorithm::ChaCha20Poly1305 => chacha_open(alg, key, nonce, aad, msg),
            _ => Err(Error::UnknownAeadAlgorithm),
        }
    }

    type HpkePrng = HpkeRustCryptoPrng;

    /// Returns an error if the KDF algorithm is not supported by this crypto provider.
    fn supports_kdf(alg: KdfAlgorithm) -> Result<(), Error> {
        match alg {
            KdfAlgorithm::HkdfSha384 => Ok(()),
            _ => Err(Error::UnknownKdfAlgorithm),
        }
    }

    /// Returns an error if the KEM algorithm is not supported by this crypto provider.
    fn supports_kem(alg: KemAlgorithm) -> Result<(), Error> {
        #[cfg(feature = "experimental")]
        if alg == KemAlgorithm::XWingDraft06 {
            return Ok(());
        }
        let _ = alg;
        Err(Error::UnknownKemAlgorithm)
    }

    /// Returns an error if the AEAD algorithm is not supported by this crypto provider.
    fn supports_aead(alg: AeadAlgorithm) -> Result<(), Error> {
        match alg {
            AeadAlgorithm::ChaCha20Poly1305 => Ok(()),
            _ => Err(Error::UnknownAeadAlgorithm),
        }
    }
}

impl rand_core::TryRng for HpkeRustCryptoPrng {
    type Error = core::convert::Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        Ok(self.rng.next_u32())
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        Ok(self.rng.next_u64())
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        self.rng.fill_bytes(dst);
        Ok(())
    }
}

impl rand_core::TryCryptoRng for HpkeRustCryptoPrng {}

impl Display for HpkeRustCrypto {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "{}", Self::name())
    }
}
