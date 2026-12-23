use alloc::{vec, vec::Vec};

use hkdf::Hkdf;
use hpke_rs_crypto::error::Error;
use sha2::Sha384;

pub(crate) fn sha384_extract(salt: &[u8], ikm: &[u8]) -> Vec<u8> {
    Hkdf::<Sha384>::extract(Some(salt), ikm)
        .0
        .as_slice()
        .into()
}

pub(crate) fn sha384_expand(
    prk: &[u8],
    info: &[u8],
    output_size: usize,
) -> Result<Vec<u8>, Error> {
    let hkdf =
        Hkdf::<Sha384>::from_prk(prk).map_err(|_| Error::HpkeInvalidOutputLength)?;
    let mut okm = vec![0u8; output_size];
    hkdf.expand(info, &mut okm)
        .map_err(|_| Error::HpkeInvalidOutputLength)?;
    Ok(okm)
}
