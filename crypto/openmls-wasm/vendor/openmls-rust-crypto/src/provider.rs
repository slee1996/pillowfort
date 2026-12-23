use std::sync::RwLock;

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305,
};
use getrandom::SysRng;
use hkdf::Hkdf;
use hpke::Hpke;
use hpke_rs_crypto::types as hpke_types;
use hpke_rs_rust_crypto::HpkeRustCrypto;
use openmls_traits::{
    crypto::OpenMlsCrypto,
    random::OpenMlsRand,
    types::{
        self, AeadType, Ciphersuite, CryptoError, ExporterSecret, HashType, HpkeAeadType,
        HpkeCiphertext, HpkeConfig, HpkeKdfType, HpkeKemType, HpkeKeyPair, SignatureScheme,
    },
};
use rand_core::{SeedableRng as _, TryRng as _, UnwrapErr};
use sha2::{Digest, Sha384};
use tls_codec::SecretVLBytes;
#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
use zeroize::Zeroize as _;

use crate::hmac;

#[derive(Debug)]
pub struct RustCrypto {
    rng: RwLock<rand_chacha::ChaCha20Rng>,
}

#[cfg(feature = "test-utils")]
impl Clone for RustCrypto {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl Default for RustCrypto {
    fn default() -> Self {
        Self {
            rng: RwLock::new(rand_chacha::ChaCha20Rng::from_rng(&mut UnwrapErr(SysRng))),
        }
    }
}

#[inline(always)]
fn validate_hpke_config(config: HpkeConfig) -> Result<(), CryptoError> {
    #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
    if matches!(
        config,
        HpkeConfig(
            HpkeKemType::XWingKemDraft6,
            HpkeKdfType::HkdfSha384,
            HpkeAeadType::ChaCha20Poly1305,
        )
    ) {
        return Ok(());
    }
    let _ = config;
    Err(CryptoError::UnsupportedCiphersuite)
}

#[inline(always)]
fn hpke_from_config(config: HpkeConfig) -> Result<Hpke<HpkeRustCrypto>, CryptoError> {
    validate_hpke_config(config)?;
    Ok(Hpke::<HpkeRustCrypto>::new(
        hpke::Mode::Base,
        hpke_types::KemAlgorithm::XWingDraft06,
        hpke_types::KdfAlgorithm::HkdfSha384,
        hpke_types::AeadAlgorithm::ChaCha20Poly1305,
    ))
}

#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
#[inline(never)]
fn ml_dsa44_key_gen(
    rng: &RwLock<rand_chacha::ChaCha20Rng>,
) -> Result<(Vec<u8>, Vec<u8>), CryptoError> {
    use ml_dsa::{Generate, Keypair};
    let sk = {
        let mut rng = rng
            .write()
            .map_err(|_| CryptoError::InsufficientRandomness)?;
        ml_dsa::SigningKey::<ml_dsa::MlDsa44>::generate_from_rng(&mut *rng)
    };
    let pk = sk.verifying_key().encode().to_vec();
    let mut seed = sk.to_seed();
    let sk_bytes = seed.to_vec();
    seed.zeroize();
    Ok((sk_bytes, pk))
}

#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
#[inline(never)]
fn ml_dsa44_verify(data: &[u8], pk: &[u8], signature: &[u8]) -> Result<(), CryptoError> {
    use ml_dsa::Verifier;
    let encoded_key: &ml_dsa::EncodedVerifyingKey<ml_dsa::MlDsa44> =
        pk.try_into().map_err(|_| CryptoError::InvalidLength)?;
    let encoded_signature: &ml_dsa::EncodedSignature<ml_dsa::MlDsa44> = signature
        .try_into()
        .map_err(|_| CryptoError::InvalidLength)?;
    let key = ml_dsa::VerifyingKey::<ml_dsa::MlDsa44>::decode(encoded_key);
    let signature = ml_dsa::Signature::<ml_dsa::MlDsa44>::decode(encoded_signature)
        .ok_or(CryptoError::InvalidSignature)?;
    key.verify(data, &signature)
        .map_err(|_| CryptoError::InvalidSignature)
}

#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
#[inline(never)]
fn ml_dsa44_sign(data: &[u8], key: &[u8]) -> Result<Vec<u8>, CryptoError> {
    use ml_dsa::Signer;
    let seed: &ml_dsa::Seed = key.try_into().map_err(|_| CryptoError::InvalidLength)?;
    let k = ml_dsa::SigningKey::<ml_dsa::MlDsa44>::from_seed(seed);
    let signature = k.sign(data);
    Ok(signature.encode().to_vec())
}

impl OpenMlsCrypto for RustCrypto {
    fn supports(&self, ciphersuite: Ciphersuite) -> Result<(), CryptoError> {
        #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
        if ciphersuite == Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44 {
            return Ok(());
        }
        let _ = ciphersuite;
        Err(CryptoError::UnsupportedCiphersuite)
    }

    fn supported_ciphersuites(&self) -> Vec<Ciphersuite> {
        vec![
            #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
            Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44,
        ]
    }

    fn hkdf_extract(
        &self,
        hash_type: HashType,
        salt: &[u8],
        ikm: &[u8],
    ) -> Result<SecretVLBytes, CryptoError> {
        match hash_type {
            HashType::Sha2_384 => Ok(Hkdf::<Sha384>::extract(Some(salt), ikm).0.as_slice().into()),
            _ => Err(CryptoError::UnsupportedHashAlgorithm),
        }
    }

    fn hmac(
        &self,
        hash_type: HashType,
        key: &[u8],
        message: &[u8],
    ) -> Result<SecretVLBytes, CryptoError> {
        hmac::hmac(hash_type, key, message)
    }

    fn hkdf_expand(
        &self,
        hash_type: HashType,
        prk: &[u8],
        info: &[u8],
        okm_len: usize,
    ) -> Result<SecretVLBytes, CryptoError> {
        match hash_type {
            HashType::Sha2_384 => {
                let hkdf = Hkdf::<Sha384>::from_prk(prk)
                    .map_err(|_| CryptoError::HkdfOutputLengthInvalid)?;
                let mut okm = vec![0u8; okm_len];
                hkdf.expand(info, &mut okm)
                    .map_err(|_| CryptoError::HkdfOutputLengthInvalid)?;
                Ok(okm.into())
            }
            _ => Err(CryptoError::UnsupportedHashAlgorithm),
        }
    }

    fn hash(&self, hash_type: HashType, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        match hash_type {
            HashType::Sha2_384 => Ok(Sha384::digest(data).as_slice().into()),
            _ => Err(CryptoError::UnsupportedHashAlgorithm),
        }
    }

    fn aead_encrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        data: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        match alg {
            AeadType::ChaCha20Poly1305 => {
                let chacha_poly = ChaCha20Poly1305::new_from_slice(key)
                    .map_err(|_| CryptoError::CryptoLibraryError)?;
                let nonce = nonce.try_into().map_err(|_| CryptoError::InvalidLength)?;
                chacha_poly
                    .encrypt(nonce, Payload { msg: data, aad })
                    .map(|r| r.as_slice().into())
                    .map_err(|_| CryptoError::CryptoLibraryError)
            }
            _ => Err(CryptoError::UnsupportedAeadAlgorithm),
        }
    }

    fn aead_decrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        ct_tag: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        match alg {
            AeadType::ChaCha20Poly1305 => {
                let chacha_poly = ChaCha20Poly1305::new_from_slice(key)
                    .map_err(|_| CryptoError::CryptoLibraryError)?;
                let nonce = nonce.try_into().map_err(|_| CryptoError::InvalidLength)?;
                chacha_poly
                    .decrypt(nonce, Payload { msg: ct_tag, aad })
                    .map(|r| r.as_slice().into())
                    .map_err(|_| CryptoError::AeadDecryptionError)
            }
            _ => Err(CryptoError::UnsupportedAeadAlgorithm),
        }
    }

    fn signature_key_gen(
        &self,
        alg: SignatureScheme,
    ) -> Result<(Vec<u8>, Vec<u8>), CryptoError> {
        #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
        if alg == SignatureScheme::MLDSA44 {
            return ml_dsa44_key_gen(&self.rng);
        }
        let _ = alg;
        Err(CryptoError::UnsupportedSignatureScheme)
    }

    fn verify_signature(
        &self,
        alg: SignatureScheme,
        data: &[u8],
        pk: &[u8],
        signature: &[u8],
    ) -> Result<(), CryptoError> {
        #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
        if alg == SignatureScheme::MLDSA44 {
            return ml_dsa44_verify(data, pk, signature);
        }
        let _ = (alg, data, pk, signature);
        Err(CryptoError::UnsupportedSignatureScheme)
    }

    fn sign(
        &self,
        alg: SignatureScheme,
        data: &[u8],
        key: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
        if alg == SignatureScheme::MLDSA44 {
            return ml_dsa44_sign(data, key);
        }
        let _ = (alg, data, key);
        Err(CryptoError::UnsupportedSignatureScheme)
    }

    fn hpke_seal(
        &self,
        config: HpkeConfig,
        pk_r: &[u8],
        info: &[u8],
        aad: &[u8],
        ptxt: &[u8],
    ) -> Result<types::HpkeCiphertext, CryptoError> {
        let (kem_output, ciphertext) = hpke_from_config(config)?
            .seal(&pk_r.into(), info, aad, ptxt, None, None, None)
            .map_err(|e| match e {
                hpke::HpkeError::InvalidInput => CryptoError::InvalidLength,
                _ => CryptoError::CryptoLibraryError,
            })?;
        Ok(HpkeCiphertext {
            kem_output: kem_output.into(),
            ciphertext: ciphertext.into(),
        })
    }

    fn hpke_open(
        &self,
        config: HpkeConfig,
        input: &types::HpkeCiphertext,
        sk_r: &[u8],
        info: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        hpke_from_config(config)?
            .open(
                input.kem_output.as_slice(),
                &sk_r.into(),
                info,
                aad,
                input.ciphertext.as_slice(),
                None,
                None,
                None,
            )
            .map_err(|_| CryptoError::HpkeDecryptionError)
    }

    fn hpke_setup_sender_and_export(
        &self,
        config: HpkeConfig,
        pk_r: &[u8],
        info: &[u8],
        exporter_context: &[u8],
        exporter_length: usize,
    ) -> Result<(Vec<u8>, ExporterSecret), CryptoError> {
        let (kem_output, context) = hpke_from_config(config)?
            .setup_sender(&pk_r.into(), info, None, None, None)
            .map_err(|_| CryptoError::SenderSetupError)?;
        let exported_secret = context
            .export(exporter_context, exporter_length)
            .map_err(|_| CryptoError::ExporterError)?;
        Ok((kem_output, exported_secret.into()))
    }

    fn hpke_setup_receiver_and_export(
        &self,
        config: HpkeConfig,
        enc: &[u8],
        sk_r: &[u8],
        info: &[u8],
        exporter_context: &[u8],
        exporter_length: usize,
    ) -> Result<ExporterSecret, CryptoError> {
        let context = hpke_from_config(config)?
            .setup_receiver(enc, &sk_r.into(), info, None, None, None)
            .map_err(|_| CryptoError::ReceiverSetupError)?;
        let exported_secret = context
            .export(exporter_context, exporter_length)
            .map_err(|_| CryptoError::ExporterError)?;
        Ok(exported_secret.into())
    }

    fn derive_hpke_keypair(
        &self,
        config: HpkeConfig,
        ikm: &[u8],
    ) -> Result<types::HpkeKeyPair, CryptoError> {
        let kp = hpke_from_config(config)?
            .derive_key_pair(ikm)
            .map_err(|e| match e {
                hpke::HpkeError::InvalidInput => CryptoError::InvalidLength,
                _ => CryptoError::CryptoLibraryError,
            })?
            .into_keys();
        Ok(HpkeKeyPair {
            private: kp.0.as_slice().into(),
            public: kp.1.as_slice().into(),
        })
    }
}

impl OpenMlsRand for RustCrypto {
    type Error = RandError;

    fn random_array<const N: usize>(&self) -> Result<[u8; N], Self::Error> {
        let mut rng = self.rng.write().map_err(|_| Self::Error::LockPoisoned)?;
        let mut out = [0u8; N];
        rng.try_fill_bytes(&mut out)
            .map_err(|_| Self::Error::NotEnoughRandomness)?;
        Ok(out)
    }

    fn random_vec(&self, len: usize) -> Result<Vec<u8>, Self::Error> {
        let mut rng = self.rng.write().map_err(|_| Self::Error::LockPoisoned)?;
        let mut out = vec![0u8; len];
        rng.try_fill_bytes(&mut out)
            .map_err(|_| Self::Error::NotEnoughRandomness)?;
        Ok(out)
    }
}

#[derive(thiserror::Error, Debug, Copy, Clone, PartialEq, Eq)]
pub enum RandError {
    #[error("Rng lock is poisoned.")]
    LockPoisoned,
    #[error("Unable to collect enough randomness.")]
    NotEnoughRandomness,
}
