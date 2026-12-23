//! # Basic Credential (Pillowfort ML-DSA-44 Single-Suite)
//!
//! An implementation of the basic credential from the MLS spec narrowed to
//! `SignatureScheme::MLDSA44`.

use std::fmt::Debug;

use openmls_traits::{
    crypto::OpenMlsCrypto,
    signatures::{Signer, SignerError},
    storage::{self, StorageProvider, CURRENT_VERSION},
    types::{CryptoError, SignatureScheme},
};

#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
use getrandom::SysRng;
#[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
use rand_core::UnwrapErr;
use serde::{Deserialize, Serialize};
use tls_codec::{SecretVLBytes, TlsDeserialize, TlsDeserializeBytes, TlsSerialize, TlsSize};
use zeroize::Zeroize;

/// A signature key pair for the basic credential.
#[derive(
    TlsSerialize, TlsSize, TlsDeserialize, TlsDeserializeBytes, serde::Serialize, serde::Deserialize,
)]
#[cfg_attr(feature = "clonable", derive(Clone))]
pub struct SignatureKeyPair {
    #[serde(with = "secret_bytes_as_vec")]
    private: SecretVLBytes,
    public: Vec<u8>,
    signature_scheme: SignatureScheme,
}

mod secret_bytes_as_vec {
    use super::*;

    pub fn serialize<S: serde::Serializer>(value: &SecretVLBytes, s: S) -> Result<S::Ok, S::Error> {
        serde::Serialize::serialize(value.as_slice(), s)
    }

    pub fn deserialize<'de, D: serde::Deserializer<'de>>(d: D) -> Result<SecretVLBytes, D::Error> {
        let mut bytes: Vec<u8> = serde::Deserialize::deserialize(d)?;
        let secret: SecretVLBytes = bytes.as_slice().into();
        bytes.zeroize();
        Ok(secret)
    }
}

impl Debug for SignatureKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignatureKeyPair")
            .field("private", &"***".to_string())
            .field("public", &self.public)
            .field("signature_scheme", &self.signature_scheme)
            .finish()
    }
}

impl Signer for SignatureKeyPair {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        match self.signature_scheme {
            #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
            SignatureScheme::MLDSA44 => {
                use ml_dsa::Signer;
                let seed: &ml_dsa::Seed = self
                    .private
                    .as_slice()
                    .try_into()
                    .map_err(|_| SignerError::SigningError)?;
                let k = ml_dsa::SigningKey::<ml_dsa::MlDsa44>::from_seed(seed);
                let signature = k.sign(payload);
                Ok(signature.encode().to_vec())
            }
            _ => Err(SignerError::SigningError),
        }
    }

    fn signature_scheme(&self) -> SignatureScheme {
        self.signature_scheme
    }
}

/// A [`Signer`] that signs with a [`SignatureKeyPair`] through an
/// [`OpenMlsCrypto`] provider.
pub struct ProviderSigner<'a, C: OpenMlsCrypto> {
    key_pair: &'a SignatureKeyPair,
    crypto: &'a C,
}

impl<C: OpenMlsCrypto> Signer for ProviderSigner<'_, C> {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        self.crypto
            .sign(
                self.key_pair.signature_scheme,
                payload,
                self.key_pair.private.as_slice(),
            )
            .map_err(|_| SignerError::SigningError)
    }

    fn signature_scheme(&self) -> SignatureScheme {
        self.key_pair.signature_scheme
    }
}

/// Compute the ID for a [`Signature`] in the key store.
fn id(public_key: &[u8], signature_scheme: SignatureScheme) -> Vec<u8> {
    const LABEL: &[u8; 22] = b"RustCryptoSignatureKey";
    let mut id = public_key.to_vec();
    id.extend_from_slice(LABEL);
    let signature_scheme = (signature_scheme as u16).to_be_bytes();
    id.extend_from_slice(&signature_scheme);
    id
}

impl SignatureKeyPair {
    /// Generates a fresh signature keypair using the [`SignatureScheme`].
    pub fn new(signature_scheme: SignatureScheme) -> Result<Self, CryptoError> {
        let (private, public) = match signature_scheme {
            #[cfg(feature = "draft-ietf-mls-pq-ciphersuites")]
            SignatureScheme::MLDSA44 => {
                use ml_dsa::{Generate, Keypair};
                let sk = ml_dsa::SigningKey::<ml_dsa::MlDsa44>::generate_from_rng(&mut UnwrapErr(
                    SysRng,
                ));
                let pk = sk.verifying_key().encode().to_vec();
                let mut seed = sk.to_seed();
                let private: SecretVLBytes = seed.as_slice().into();
                seed.zeroize();
                (private, pk)
            }
            _ => return Err(CryptoError::UnsupportedSignatureScheme),
        };

        Ok(Self {
            private,
            public,
            signature_scheme,
        })
    }

    /// Generates a fresh signature key pair for `signature_scheme` using the
    /// crypto provider.
    pub fn generate(
        crypto: &impl OpenMlsCrypto,
        signature_scheme: SignatureScheme,
    ) -> Result<Self, CryptoError> {
        let (mut private, public) = crypto.signature_key_gen(signature_scheme)?;
        let secret: SecretVLBytes = private.as_slice().into();
        private.zeroize();
        Ok(Self {
            private: secret,
            public,
            signature_scheme,
        })
    }

    /// A [`Signer`] for this key pair that signs through the crypto provider
    /// instead of RustCrypto.
    pub fn signer<'a, C: OpenMlsCrypto>(&'a self, crypto: &'a C) -> ProviderSigner<'a, C> {
        ProviderSigner {
            key_pair: self,
            crypto,
        }
    }

    /// Create a new signature key pair from the raw keys.
    pub fn from_raw(
        signature_scheme: SignatureScheme,
        mut private: Vec<u8>,
        public: Vec<u8>,
    ) -> Self {
        let secret: SecretVLBytes = private.as_slice().into();
        private.zeroize();
        Self {
            private: secret,
            public,
            signature_scheme,
        }
    }

    pub fn id(&self) -> StorageId {
        StorageId {
            value: id(&self.public, self.signature_scheme),
        }
    }

    /// Store this signature key pair in the key store.
    #[openmls_traits::maybe_async]
    pub async fn store<T>(&self, store: &T) -> Result<(), T::Error>
    where
        T: StorageProvider<CURRENT_VERSION>,
    {
        store.write_signature_key_pair(&self.id(), self).await
    }

    /// Read a signature key pair from the key store.
    #[openmls_traits::maybe_async]
    pub async fn read(
        store: &impl StorageProvider<CURRENT_VERSION>,
        public_key: &[u8],
        signature_scheme: SignatureScheme,
    ) -> Option<Self> {
        store
            .signature_key_pair(&StorageId {
                value: id(public_key, signature_scheme),
            })
            .await
            .ok()
            .flatten()
    }

    /// Delete a signature key pair from the key store.
    #[openmls_traits::maybe_async]
    pub async fn delete<T: StorageProvider<CURRENT_VERSION>>(
        store: &T,
        public_key: &[u8],
        signature_scheme: SignatureScheme,
    ) -> Result<(), T::Error> {
        let id = StorageId {
            value: id(public_key, signature_scheme),
        };
        store.delete_signature_key_pair(&id).await
    }

    /// Get the public key as byte slice.
    pub fn public(&self) -> &[u8] {
        self.public.as_ref()
    }

    /// Get the public key as byte vector.
    pub fn to_public_vec(&self) -> Vec<u8> {
        self.public.clone()
    }

    /// Get the [`SignatureScheme`] of this signature key.
    pub fn signature_scheme(&self) -> SignatureScheme {
        self.signature_scheme
    }

    #[cfg(feature = "test-utils")]
    pub fn private(&self) -> &[u8] {
        self.private.as_slice()
    }
}

// Storage

#[derive(Debug, Serialize, Deserialize)]
pub struct StorageId {
    value: Vec<u8>,
}

impl From<Vec<u8>> for StorageId {
    fn from(vec: Vec<u8>) -> Self {
        StorageId { value: vec }
    }
}

impl storage::Key<CURRENT_VERSION> for StorageId {}
impl storage::traits::SignaturePublicKey<CURRENT_VERSION> for StorageId {}

impl storage::Entity<CURRENT_VERSION> for SignatureKeyPair {}
impl storage::traits::SignatureKeyPair<CURRENT_VERSION> for SignatureKeyPair {}
