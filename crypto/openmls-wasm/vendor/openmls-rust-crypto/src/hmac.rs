use hmac::{KeyInit, Mac};
use openmls_traits::types::{CryptoError, HashType};
use sha2::Sha384;
use tls_codec::SecretVLBytes;

type HmacSha384 = hmac::Hmac<Sha384>;

pub(crate) fn hmac(
    hash_type: HashType,
    key: &[u8],
    message: &[u8],
) -> Result<SecretVLBytes, CryptoError> {
    match hash_type {
        HashType::Sha2_384 => {
            let mut mac =
                HmacSha384::new_from_slice(key).map_err(|_| CryptoError::InvalidLength)?;
            mac.update(message);
            let digest = mac.finalize().into_bytes().as_slice().to_vec();
            Ok(SecretVLBytes::new(digest))
        }
        _ => Err(CryptoError::UnsupportedHashAlgorithm),
    }
}
