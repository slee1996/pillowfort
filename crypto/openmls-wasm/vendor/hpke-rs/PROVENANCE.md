# Pillowfort HPKE and Post-Quantum Suite (`0x0020`) Dependency Fork Provenance

Pillowfort permits **only** MLS ciphersuite `0x0020` (decimal `32`):
`MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44`
(`draft-ietf-mls-pq-ciphersuites` in OpenMLS `0.10.0`, combining the hybrid
X-Wing KEM `ML-KEM-768 + X25519`, 256-bit `ChaCha20-Poly1305` AEAD,
`SHA-384` / `HKDF-SHA384`, and FIPS 204 `ML-DSA-44` signatures).

All vendored crates come from Cargo's verified crates.io archives; package
versions remain identical to upstream and are selected exclusively through the
root `[patch.crates-io]` entries in `crypto/openmls-wasm/Cargo.toml`.

## December 23, 2026 Post-Quantum Cutover (OpenMLS `0.10.0`)

| Vendor directory | Upstream crate | License | Upstream Git commit | crates.io archive SHA-256 |
| --- | --- | --- | --- | --- |
| `hpke-rs` | `hpke-rs` `0.8.3` | MPL-2.0 | `ba253df469d83ff57f7bf2b94a17547fbb49f862` | `4be42d67c937d00753051516e656707f224cda1263552184de618ee0769a68de` |
| `hpke-rs-rust-crypto` | `hpke-rs-rust-crypto` `0.8.1` | MPL-2.0 | `764247886d3fdd0868e9f3af5fc8120c2debfd94` | `cbff235a1e3534ad9b7903e219ff5be09d0c251d0d956bccb0937a65034f10c7` |
| `openmls-rust-crypto` | `openmls_rust_crypto` `0.7.0` | MIT | `b6ba93c45caede1161d2397e1d346b819ba53d1c` | `2de8d769a3eaf9f67dc3dd06f087a39ec2de6ec942894e20a1d3dcbbcd8b3e3c` |
| `openmls-basic-credential` | `openmls_basic_credential` `0.7.0` | MIT | `b6ba93c45caede1161d2397e1d346b819ba53d1c` | `be447e7659659971f879830a3f1eb6b3537b308f658dc2d27b54e76961373041` |
| `openmls-memory-storage` | `openmls_memory_storage` `0.7.0` | MIT | `b6ba93c45caede1161d2397e1d346b819ba53d1c` | `ee9949127e387f0d9e890421606a55086aac1c78adbd3d4eaec7fa5127f296cc` |

- OpenMLS repository: https://github.com/openmls/openmls
- HPKE repository: https://github.com/celabshq/libcrux (`crates/protocols/hpke`)
- `fluvio-wasm-timer` was retired completely: OpenMLS `0.10.0`'s `js` feature uses `web-time` directly.

### Exact Local Changes Relative to Upstream Archives

1. **`hpke-rs` `0.8.3`**:
   - Replaces the single `libcrux_sha3::shake256_ema(&mut seed, ikm)` call in
     `src/kem.rs::pq_derive_keypair_seed` with RustCrypto `shake::Shake256`
     (`shake = "0.1"` with `features = ["zeroize"]`, already present in the
     dependency graph via `x-wing` and `ml-dsa`). This removes `libcrux-sha3`,
     `hax-lib-macros`, and unmaintained `proc-macro-error2` while wiping the
     SHAKE256 sponge state on drop.
   - Removes the unused `hpke-rs-libcrux` optional re-export, benchmark
     targets, and `libcrux`-dependent unit test files (`src/test_aead.rs`,
     `src/test_kdf.rs`).
   - Leaves all RFC 9180 / `draft-ietf-hpke-pq` framing, key-schedule, and
     labeled-derivation logic verbatim.

2. **`hpke-rs-rust-crypto` `0.8.1`**:
   - Narrows the backend to Pillowfort's sole PQ HPKE suite:
     `KemAlgorithm::XWingDraft06` (via `x-wing` `0.1` with `features = ["zeroize"]`),
     `TwoStageKdfAlgorithm::HkdfSha384` (via `hkdf` + `sha2::Sha384`), and
     `AeadAlgorithm::ChaCha20Poly1305` (via `chacha20poly1305` with
     `features = ["alloc", "zeroize"]`).
   - Removes unused classical and standalone-KEM dependencies (`p256`, `p384`,
     `k256`, `elliptic-curve`, `x25519-dalek` direct dep, `aes-gcm`, `ml-kem`
     direct dep, `subtle`, benchmarks).
   - Every unsupported KEM, KDF, or AEAD fails closed with `UnknownKemAlgorithm`,
     `UnsupportedKemOperation`, `UnknownKdfAlgorithm`, or `UnknownAeadAlgorithm`.
     Classical DH hooks (`dh`, `secret_to_public`, `dh_validate_sk`) always fail
     closed.

3. **`openmls-rust-crypto` `0.7.0`**:
   - Advertises and accepts **only**
     `Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44` (`0x0020`).
   - Validates `HpkeConfig(XWingKemDraft6, HkdfSha384, ChaCha20Poly1305)` at
     every HPKE entrypoint, returning `CryptoError::UnsupportedCiphersuite` for
     every other configuration.
   - Restricts signatures to `SignatureScheme::MLDSA44` (via `ml-dsa` with
     `default-features = false, features = ["alloc", "rand_core", "zeroize"]`),
     AEAD to `AeadType::ChaCha20Poly1305` (with `zeroize`), and hash/HKDF/HMAC
     to `HashType::Sha2_384`.
   - Removes unused `p256`, `p384`, `ed25519-dalek`, `aes-gcm`, `MLDSA65`, and
     `MLDSA87` branches and dependencies. Zeroizes temporary seed copies on key
     generation.

4. **`openmls-basic-credential` `0.7.0`**:
   - Restricts `SignatureKeyPair` generation and `Signer::sign` strictly to
     `SignatureScheme::MLDSA44` (using `ml-dsa` with `zeroize` and `SysRng`
     entropy), preserving upstream `SecretVLBytes` storage zeroization and
     explicitly wiping the temporary seed array after constructing `SecretVLBytes`.
   - Removes `p256`, `p384`, `ed25519-dalek`, `MLDSA65`, `MLDSA87`, and the
     unused `openmls_libcrux_crypto` dev-dependency.

5. **`openmls-memory-storage` `0.7.0`**:
   - Retains Pillowfort's zeroizing storage patch (`WipedJsonWriter`,
     `replace_value`, `remove_value`, `Drop for MemoryStorage`, and wiping
     removed entries across `delete_all_encryption_epoch_key_pairs`,
     `clear_proposal_queue`, `append`, `remove_item`, and `read_list`).
   - See `vendor/openmls-memory-storage/PILLOWFORT-PATCH.md`.

## Verification & Rebuilding Reviewed Browser Artifacts

`tests/hpke_pq_suite.rs` exercises:
- Direct `X-Wing / HKDF-SHA384 / ChaCha20-Poly1305` HPKE seal/open and
  deterministic `derive_key_pair` against `draft-connolly-cfrg-xwing-kem` /
  `draft-ietf-hpke-pq` SHAKE256 labeled key derivation;
- OpenMLS `RustCrypto` provider ML-DSA-44 keygen/sign/verify, `SignatureKeyPair`
  persistence, HPKE seal/open/exporters, and FIPS 204 ML-DSA-44 KAT verification;
- Fail-closed rejection of every non-`0x0020` MLS ciphersuite (including all
  classical suites `1..7`), signature scheme (`ED25519`, `ECDSA_*`, `MLDSA65`,
  `MLDSA87`), HPKE configuration, KDF, AEAD, and removed KEM.

Required verification and rebuild commands:

```sh
RUSTC="$(rustup which --toolchain 1.94.1 rustc)" \
RUSTDOC="$(rustup which --toolchain 1.94.1 rustdoc)" \
  rustup run 1.94.1 cargo test --locked --manifest-path crypto/openmls-wasm/Cargo.toml
bash scripts/build-openmls-wasm.sh
node scripts/verify-openmls-artifacts.mjs
```
