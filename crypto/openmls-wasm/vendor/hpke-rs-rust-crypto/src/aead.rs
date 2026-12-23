use alloc::{format, vec::Vec};

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305 as RC_ChaCha20Poly1305,
};
use hpke_rs_crypto::{error::Error, types::AeadAlgorithm, HpkeCrypto};

use super::HpkeRustCrypto;

pub(crate) fn chacha_seal(
    key: &[u8],
    nonce: &[u8],
    aad: &[u8],
    msg: &[u8],
) -> Result<Vec<u8>, Error> {
    let nonce = nonce.try_into().map_err(|_| Error::AeadInvalidNonce)?;
    let cipher = RC_ChaCha20Poly1305::new_from_slice(key)
        .map_err(|e| Error::CryptoLibraryError(format!("AEAD error: {:?}", e)))?;
    cipher
        .encrypt(nonce, Payload { msg, aad })
        .map_err(|e| Error::CryptoLibraryError(format!("AEAD error: {:?}", e)))
}

pub(crate) fn chacha_open(
    alg: AeadAlgorithm,
    key: &[u8],
    nonce: &[u8],
    aad: &[u8],
    msg: &[u8],
) -> Result<Vec<u8>, Error> {
    let nonce = nonce.try_into().map_err(|_| Error::AeadInvalidNonce)?;
    let tag_length = HpkeRustCrypto::aead_tag_length(alg);
    if msg.len() < tag_length {
        return Err(Error::AeadInvalidCiphertext);
    }

    let cipher = RC_ChaCha20Poly1305::new_from_slice(key)
        .map_err(|e| Error::CryptoLibraryError(format!("AEAD error: {:?}", e)))?;

    cipher
        .decrypt(nonce, Payload { msg, aad })
        .map_err(|_| Error::AeadOpenError)
}
