use hpke_rs::{
    hpke_types::{AeadAlgorithm, KdfAlgorithm, KemAlgorithm, TwoStageKdfAlgorithm},
    Hpke, Mode,
};
use hpke_rs_crypto::{HpkeCrypto, HpkeDefaultPrng};
use hpke_rs_rust_crypto::HpkeRustCrypto;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::RustCrypto;
use openmls_traits::{
    crypto::OpenMlsCrypto,
    signatures::Signer,
    types::{
        AeadType, Ciphersuite, CryptoError, HashType, HpkeAeadType, HpkeCiphertext, HpkeConfig,
        HpkeKdfType, HpkeKemType, SignatureScheme,
    },
};

fn hex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2));
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn pq_suite_hpke_config() -> HpkeConfig {
    HpkeConfig(
        HpkeKemType::XWingKemDraft6,
        HpkeKdfType::HkdfSha384,
        HpkeAeadType::ChaCha20Poly1305,
    )
}

#[test]
fn mls_ciphersuite_0x0020_hpke_round_trip() {
    let mut hpke = Hpke::<HpkeRustCrypto>::new(
        Mode::Base,
        KemAlgorithm::XWingDraft06,
        KdfAlgorithm::HkdfSha384,
        AeadAlgorithm::ChaCha20Poly1305,
    );
    let (receiver_private, receiver_public) = hpke
        .generate_key_pair()
        .expect("PQ suite 0x0020 X-Wing key generation must remain available")
        .into_keys();
    assert_eq!(receiver_private.as_slice().len(), 32);
    assert_eq!(receiver_public.as_slice().len(), 1_216);

    let info = b"Pillowfort MLS ciphersuite 0x0020 HPKE test";
    let aad = b"authenticated test metadata";
    let plaintext = b"post-quantum application event";

    let (encapsulated, ciphertext) = hpke
        .seal(&receiver_public, info, aad, plaintext, None, None, None)
        .expect("PQ suite 0x0020 HPKE sealing must remain available");
    assert_eq!(encapsulated.len(), 1_120);
    let opened = hpke
        .open(
            &encapsulated,
            &receiver_private,
            info,
            aad,
            &ciphertext,
            None,
            None,
            None,
        )
        .expect("PQ suite 0x0020 HPKE opening must remain available");

    assert_eq!(opened, plaintext);
}

#[test]
fn pq_provider_signatures_hpke_and_exporters_round_trip() {
    let crypto = RustCrypto::default();
    let suite = Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44;
    assert_eq!(u16::from(suite), 0x0020);
    assert_eq!(crypto.supported_ciphersuites(), vec![suite]);
    assert_eq!(crypto.supports(suite), Ok(()));

    let message = b"Pillowfort PQ suite 0x0020 provider regression";
    let (private, public) = crypto.signature_key_gen(SignatureScheme::MLDSA44).unwrap();
    assert_eq!(private.len(), 32);
    assert_eq!(public.len(), 1_312);
    let signature = crypto.sign(SignatureScheme::MLDSA44, message, &private).unwrap();
    assert_eq!(signature.len(), 2_420);
    crypto
        .verify_signature(SignatureScheme::MLDSA44, message, &public, &signature)
        .unwrap();
    assert!(crypto
        .verify_signature(SignatureScheme::MLDSA44, b"tampered", &public, &signature)
        .is_err());

    let signer = SignatureKeyPair::new(SignatureScheme::MLDSA44).unwrap();
    assert_eq!(signer.public().len(), 1_312);
    let signature = signer.sign(message).unwrap();
    assert_eq!(signature.len(), 2_420);
    crypto
        .verify_signature(SignatureScheme::MLDSA44, message, signer.public(), &signature)
        .unwrap();
    let persisted = serde_json::to_vec(&signer).unwrap();
    let restored: SignatureKeyPair = serde_json::from_slice(&persisted).unwrap();
    assert_eq!(restored.public(), signer.public());
    crypto
        .verify_signature(
            SignatureScheme::MLDSA44,
            message,
            restored.public(),
            &restored.sign(message).unwrap(),
        )
        .unwrap();

    // Verify our RustCrypto `shake::Shake256` labeled key derivation produces the
    // exact draft-ietf-hpke-pq X-Wing seed computed independently by OpenSSL SHAKE256.
    let keys = crypto
        .derive_hpke_keypair(pq_suite_hpke_config(), &[7; 32])
        .unwrap();
    let repeated = crypto
        .derive_hpke_keypair(pq_suite_hpke_config(), &[7; 32])
        .unwrap();
    assert_eq!(keys.public, repeated.public);
    assert_eq!(&*keys.private, &*repeated.private);
    assert_eq!(keys.public.len(), 1_216);
    assert_eq!(
        &*keys.private,
        hex("33cb03c8334474d6af395b4f7c13cefd0d57c080492cc310da74bae0c808b263")
    );

    let info = b"MLS PQ provider info";
    let aad = b"MLS PQ authenticated metadata";
    let sealed = crypto
        .hpke_seal(pq_suite_hpke_config(), &keys.public, info, aad, message)
        .unwrap();
    assert_eq!(sealed.kem_output.as_slice().len(), 1_120);
    assert_eq!(
        crypto
            .hpke_open(pq_suite_hpke_config(), &sealed, &keys.private, info, aad)
            .unwrap(),
        message,
    );
    assert!(crypto
        .hpke_open(
            pq_suite_hpke_config(),
            &sealed,
            &keys.private,
            info,
            b"tampered"
        )
        .is_err());

    let context = b"MLS PQ exporter";
    let (enc, sender_secret) = crypto
        .hpke_setup_sender_and_export(pq_suite_hpke_config(), &keys.public, info, context, 48)
        .unwrap();
    assert_eq!(enc.len(), 1_120);
    let receiver_secret = crypto
        .hpke_setup_receiver_and_export(
            pq_suite_hpke_config(),
            &enc,
            &keys.private,
            info,
            context,
            48,
        )
        .unwrap();
    assert_eq!(&*sender_secret, &*receiver_secret);
}

#[test]
fn provider_rejects_every_non_pq_ciphersuite_signature_hash_and_aead() {
    let crypto = RustCrypto::default();
    for id in [
        1_u16, 2, 3, 4, 5, 6, 7, 0x0010, 0x0011, 0x0012, 0x0013, 0x0014, 0x0015, 0x0021, 0x0022,
        0x0023,
    ] {
        if let Ok(suite) = Ciphersuite::try_from(id) {
            assert_eq!(
                crypto.supports(suite),
                Err(CryptoError::UnsupportedCiphersuite),
                "ciphersuite 0x{id:04x} must be rejected"
            );
        }
    }

    for scheme in [
        SignatureScheme::ED25519,
        SignatureScheme::ECDSA_SECP256R1_SHA256,
        SignatureScheme::ECDSA_SECP384R1_SHA384,
        SignatureScheme::ECDSA_SECP521R1_SHA512,
        SignatureScheme::ED448,
        SignatureScheme::MLDSA65,
        SignatureScheme::MLDSA87,
    ] {
        assert_eq!(
            crypto.signature_key_gen(scheme),
            Err(CryptoError::UnsupportedSignatureScheme)
        );
        assert_eq!(
            crypto.sign(scheme, b"message", &[]),
            Err(CryptoError::UnsupportedSignatureScheme)
        );
        assert_eq!(
            crypto.verify_signature(scheme, b"message", &[], &[]),
            Err(CryptoError::UnsupportedSignatureScheme),
        );
        assert!(matches!(
            SignatureKeyPair::new(scheme),
            Err(CryptoError::UnsupportedSignatureScheme)
        ));
        // Loading raw/persisted unsupported keys must not bypass signing rejection.
        assert!(SignatureKeyPair::from_raw(scheme, vec![], vec![])
            .sign(b"message")
            .is_err());
    }

    for hash in [HashType::Sha2_256, HashType::Sha2_512] {
        assert_eq!(
            crypto.hash(hash, b"message"),
            Err(CryptoError::UnsupportedHashAlgorithm)
        );
        assert_eq!(
            crypto.hkdf_extract(hash, b"salt", b"ikm"),
            Err(CryptoError::UnsupportedHashAlgorithm)
        );
        assert_eq!(
            crypto.hkdf_expand(hash, &[0u8; 32], b"info", 32),
            Err(CryptoError::UnsupportedHashAlgorithm)
        );
        assert_eq!(
            crypto.hmac(hash, b"key", b"message"),
            Err(CryptoError::UnsupportedHashAlgorithm)
        );
    }

    for aead in [AeadType::Aes128Gcm, AeadType::Aes256Gcm] {
        let key = vec![0u8; aead.key_size()];
        let nonce = vec![0u8; aead.nonce_size()];
        assert_eq!(
            crypto.aead_encrypt(aead, &key, b"msg", &nonce, b"aad"),
            Err(CryptoError::UnsupportedAeadAlgorithm)
        );
        assert_eq!(
            crypto.aead_decrypt(aead, &key, &[0u8; 32], &nonce, b"aad"),
            Err(CryptoError::UnsupportedAeadAlgorithm)
        );
    }
}

#[test]
fn every_provider_hpke_entrypoint_rejects_non_0x0020_configuration() {
    let crypto = RustCrypto::default();
    let mut unsupported = Vec::new();
    for kem in [
        HpkeKemType::DhKem25519,
        HpkeKemType::DhKemP256,
        HpkeKemType::DhKemP384,
        HpkeKemType::DhKemP521,
        HpkeKemType::DhKem448,
        HpkeKemType::MlKem768,
        HpkeKemType::MlKem1024,
        HpkeKemType::MlKem768P256,
        HpkeKemType::MlKem1024P384,
    ] {
        unsupported.push((kem, HpkeKdfType::HkdfSha384, HpkeAeadType::ChaCha20Poly1305));
    }
    for kdf in [HpkeKdfType::HkdfSha256, HpkeKdfType::HkdfSha512] {
        unsupported.push((
            HpkeKemType::XWingKemDraft6,
            kdf,
            HpkeAeadType::ChaCha20Poly1305,
        ));
    }
    for aead in [
        HpkeAeadType::AesGcm128,
        HpkeAeadType::AesGcm256,
        HpkeAeadType::Export,
    ] {
        unsupported.push((HpkeKemType::XWingKemDraft6, HpkeKdfType::HkdfSha384, aead));
    }
    let ciphertext = HpkeCiphertext {
        kem_output: vec![].into(),
        ciphertext: vec![].into(),
    };
    for (kem, kdf, aead) in unsupported {
        let config = || HpkeConfig(kem, kdf, aead);
        assert!(matches!(
            crypto.derive_hpke_keypair(config(), &[]),
            Err(CryptoError::UnsupportedCiphersuite),
        ));
        assert!(matches!(
            crypto.hpke_seal(config(), &[], &[], &[], &[]),
            Err(CryptoError::UnsupportedCiphersuite),
        ));
        assert_eq!(
            crypto.hpke_open(config(), &ciphertext, &[], &[], &[]),
            Err(CryptoError::UnsupportedCiphersuite),
        );
        assert!(matches!(
            crypto.hpke_setup_sender_and_export(config(), &[], &[], &[], 48),
            Err(CryptoError::UnsupportedCiphersuite),
        ));
        assert!(matches!(
            crypto.hpke_setup_receiver_and_export(config(), &[], &[], &[], &[], 48),
            Err(CryptoError::UnsupportedCiphersuite),
        ));
    }
}

#[test]
fn hpke_backend_rejects_removed_kems_kdfs_and_aeads_without_fallback() {
    assert!(HpkeRustCrypto::supports_kem(KemAlgorithm::XWingDraft06).is_ok());
    assert!(HpkeRustCrypto::supports_kdf(KdfAlgorithm::HkdfSha384).is_ok());
    assert!(HpkeRustCrypto::supports_aead(AeadAlgorithm::ChaCha20Poly1305).is_ok());

    let mut rng = HpkeRustCrypto::try_prng().unwrap();
    #[allow(deprecated)]
    for kem in [
        KemAlgorithm::DhKem25519,
        KemAlgorithm::DhKemP256,
        KemAlgorithm::DhKemP384,
        KemAlgorithm::DhKemP521,
        KemAlgorithm::DhKemK256,
        KemAlgorithm::DhKem448,
        KemAlgorithm::XWingDraft06Obsolete,
        KemAlgorithm::MlKem512,
        KemAlgorithm::MlKem768,
        KemAlgorithm::MlKem1024,
        KemAlgorithm::MlKem768P256,
        KemAlgorithm::MlKem1024P384,
    ] {
        assert!(HpkeRustCrypto::supports_kem(kem).is_err());
        assert!(HpkeRustCrypto::dh(kem, &[0; 32], &[1; 32]).is_err());
        assert!(HpkeRustCrypto::secret_to_public(kem, &[1; 32]).is_err());
        assert!(HpkeRustCrypto::kem_key_gen(kem, &mut rng).is_err());
        assert!(HpkeRustCrypto::dh_validate_sk(kem, &[1; 32]).is_err());
        assert!(HpkeRustCrypto::kem_key_gen_derand(kem, &[1; 32]).is_err());
        assert!(HpkeRustCrypto::kem_encaps(kem, &[0; 32], &mut rng).is_err());
        assert!(HpkeRustCrypto::kem_decaps(kem, &[0; 32], &[1; 32]).is_err());
    }

    for kdf in [
        KdfAlgorithm::HkdfSha256,
        KdfAlgorithm::HkdfSha512,
        KdfAlgorithm::Shake128,
        KdfAlgorithm::Shake256,
        KdfAlgorithm::TurboShake128,
        KdfAlgorithm::TurboShake256,
    ] {
        assert!(HpkeRustCrypto::supports_kdf(kdf).is_err());
    }
    for kdf in [
        TwoStageKdfAlgorithm::HkdfSha256,
        TwoStageKdfAlgorithm::HkdfSha512,
    ] {
        assert!(HpkeRustCrypto::kdf_extract(kdf, b"salt", b"ikm").is_err());
        assert!(HpkeRustCrypto::kdf_expand(kdf, &[0; 32], b"info", 32).is_err());
    }

    for aead in [
        AeadAlgorithm::Aes128Gcm,
        AeadAlgorithm::Aes256Gcm,
        AeadAlgorithm::HpkeExport,
    ] {
        assert!(HpkeRustCrypto::supports_aead(aead).is_err());
        assert!(HpkeRustCrypto::aead_seal(aead, &[0; 32], &[0; 12], b"aad", b"msg").is_err());
        assert!(HpkeRustCrypto::aead_open(aead, &[0; 32], &[0; 12], b"aad", &[0; 32]).is_err());
    }
}

// Independent external Known Answer Test from draft-connolly-cfrg-xwing-kem
// (test-vectors.json vector 0). Verifies deterministic X-Wing key derivation
// and decapsulation against the specification vector.
#[test]
fn backend_matches_cfrg_xwing_draft06_kat_vector_0() {
    let crypto = RustCrypto::default();
    let seed = hex("7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26");
    let expected_ss = hex("d2df0522128f09dd8e2c92b1e905c793d8f57a54c3da25861f10bf4ca613e384");
    let expected_pk_sha384 =
        hex("0b7c8eb51d73a550756c072baa5543c605225778d1b8b74e705830e235d92345be51f749435a900521aba206f8899915");
    let ct = hex(concat!(
        "b83aa828d4d62b9a83ceffe1d3d3bb1ef31264643c070c5798927e41fb07914a",
        "273f8f96e7826cd5375a283d7da885304c5de0516a0f0654243dc5b97f8bfeb8",
        "31f68251219aabdd723bc6512041acbaef8af44265524942b902e68ffd23221c",
        "da70b1b55d776a92d1143ea3a0c475f63ee6890157c7116dae3f62bf72f60acd",
        "2bb8cc31ce2ba0de364f52b8ed38c79d719715963a5dd3842d8e8b43ab704e47",
        "59b5327bf027c63c8fa857c4908d5a8a7b88ac7f2be394d93c3706ddd4e698cc",
        "6ce370101f4d0213254238b4a2e8821b6e414a1cf20f6c1244b699046f5a01ca",
        "a0a1a55516300b40d2048c77cc73afba79afeea9d2c0118bdf2adb8870dc328c",
        "5516cc45b1a2058141039e2c90a110a9e16b318dfb53bd49a126d6b73f215787",
        "517b8917cc01cabd107d06859854ee8b4f9861c226d3764c87339ab16c3667d2",
        "f49384e55456dd40414b70a6af841585f4c90c68725d57704ee8ee7ce6e2f9be",
        "582dbee985e038ffc346ebfb4e22158b6c84374a9ab4a44e1f91de5aac5197f8",
        "9bc5e5442f51f9a5937b102ba3beaebf6e1c58380a4a5fedce4a4e5026f88f52",
        "8f59ffd2db41752b3a3d90efabe463899b7d40870c530c8841e8712b733668ed",
        "033adbfafb2d49d37a44d4064e5863eb0af0a08d47b3cc888373bc05f7a33b84",
        "1bc2587c57eb69554e8a3767b7506917b6b70498727f16eac1a36ec8d8cfaf75",
        "1549f2277db277e8a55a9a5106b23a0206b4721fa9b3048552c5bd5b594d6e24",
        "7f38c18c591aea7f56249c72ce7b117afcc3a8621582f9cf71787e183dee0936",
        "7976e98409ad9217a497df888042384d7707a6b78f5f7fb8409e3b5351753734",
        "61b776002d799cbad62860be70573ecbe13b246e0da7e93a52168e0fb6a9756b",
        "895ef7f0147a0dc81bfa644b088a9228160c0f9acf1379a2941cd28c06ebc80e",
        "44e17aa2f8177010afd78a97ce0868d1629ebb294c5151812c583daeb8868522",
        "0f4da9118112e07041fcc24d5564a99fdbde28869fe0722387d7a9a4d16e1cc8",
        "555917e09944aa5ebaaaec2cf62693afad42a3f518fce67d273cc6c9fb5472b3",
        "80e8573ec7de06a3ba2fd5f931d725b493026cb0acbd3fe62d00e4c790d965d7",
        "a03a3c0b4222ba8c2a9a16e2ac658f572ae0e746eafc4feba023576f08942278",
        "a041fb82a70a595d5bacbf297ce2029898a71e5c3b0d1c6228b485b1ade509b3",
        "5fbca7eca97b2132e7cb6bc465375146b7dceac969308ac0c2ac89e7863eb894",
        "3015b24314cafb9c7c0e85fe543d56658c213632599efabfc1ec49dd8c88547b",
        "b2cc40c9d38cbd3099b4547840560531d0188cd1e9c23a0ebee0a03d5577d66b",
        "1d2bcb4baaf21cc7fef1e03806ca96299df0dfbc56e1b2b43e4fc20c37f834c4",
        "af62127e7dae86c3c25a2f696ac8b589dec71d595bfbe94b5ed4bc07d800b330",
        "796fda89edb77be0294136139354eb8cd37591578f9c600dd9be8ec6219fdd50",
        "7adf3397ed4d68707b8d13b24ce4cd8fb22851bfe9d632407f31ed6f7cb1600d",
        "e56f17576740ce2a32fc5145030145cfb97e63e0e41d354274a079d3e6fb2e15"
    ));
    assert_eq!(ct.len(), 1_120);

    let (pk, sk) = HpkeRustCrypto::kem_key_gen_derand(KemAlgorithm::XWingDraft06, &seed).unwrap();
    assert_eq!(pk.len(), 1_216);
    assert_eq!(sk, seed);
    assert_eq!(
        crypto.hash(HashType::Sha2_384, &pk).unwrap(),
        expected_pk_sha384
    );

    let ss = HpkeRustCrypto::kem_decaps(KemAlgorithm::XWingDraft06, &ct, &sk).unwrap();
    assert_eq!(ss, expected_ss);
}

// Cross-implementation FIPS 204 ML-DSA-44 verification against @noble/post-quantum 0.8.1.
// Public key generated independently in JS from seed [1, 2, ..., 32].
#[test]
fn provider_mldsa44_matches_fips204_cross_implementation_vector() {
    let crypto = RustCrypto::default();
    let seed: Vec<u8> = (1u8..=32u8).collect();
    let expected_pk_sha384 = hex(
        "e5648ace72cd9a908717e2d421464b7fe870a980720ccb1b0315ca0775f5e052c748395016966fe642d42b4a7ec6ad28",
    );
    let noble_pk = hex(concat!(
        "510c9bfd1dd7374f4e8ae71dd58281106a93412ed8fa357f74bbb4661ecb1921",
        "bbf5c5c1581a2938337268faf0ecdad96d59fac1955cb4bba3b9e590577f9f42",
        "2830eea4583d87978016894661d4d506c852192f14ba6503c146fdf4d4219ea8",
        "6db40db1c436d9b775d4f2d05b94209c5fe0db26cc5ca24e35d192f718931def",
        "d0fe4d68ae86bda7a9bb12b124e0f3d77cd30f1c43a8c0b6adda32f788a3f873",
        "14b4982e79f41b8f511e672d1ac76f0ff2b03b5dd3c40d47009583565162198c",
        "889cfecf37865d64727d63c1aa0e588cafe9cc4e2e4111f99e49d5c42d948e81",
        "dca90530896aba38f425f44eac1862bc7210c069db1bf331a15723a4708d820a",
        "478a77c816d068533091b75df820a1d5ed1cafbebb2cf478b0963136b7e0fecb",
        "f5f2fc53741344a554bed2548792eac9d963ecf1036b127b2387e4188712c087",
        "2f068907a9668edd6d05f930a1c5d17b1c1899cdf83253f6fe39c41014d8a85a",
        "11fc7248de72f3ac5b97bffd30707e15b6169c5f4c317ec91905b7587126995d",
        "aee7441f07a8138d7fc430a56a4ac791d0eef5d2c11996f1e3c9d5ba09880cc2",
        "91f07bb0eb855e2040036d22ea751f6da74c525008b2b50377faf8732b478c21",
        "32958d725d662dc4c8e867e2be743f856a551d6157003786a0d12035164e2b26",
        "623a892c660399eeb6ce5af9d53c18d45784090868e937381ab5f10c150fc228",
        "dada7d11722b7066e11f466d48f0daa4ef16d645f17cb20565073a31b7f5e80c",
        "d9661e5d26328ef0343101e4632aed15e6d6ac5ed04dade3fc756976a4f76554",
        "e04d5cacd36097e4394f752c44c5c2a3e4188187a476f9512532ab4406c293fb",
        "dd197bea156d408aa8674488726fd7e19357d50b1f2f45e81c5fa05c46661cf7",
        "5e62baed5cf5cfd49cbdc73f8d3e652e19ab507b3aaf0b8e5b9e7be14fccc3a9",
        "543a9bd9a397b873ab4c4c93c04ce49761bef5434b4ad5994c8e91675a1047ac",
        "99063cf67dd0837dda955ce8a9c7b84d4a8a478cf46cf3f2e56df481737733de",
        "56a56ad30083e6c69322bd905a70db212442d3cc35bb2f55043607aaa16bcaa9",
        "2302f1f9d4a8a356ac25fd962e134d129b4f9c170c589a6471d9dcba647e68e4",
        "1d45067fe7db3c4a34c4aef74538fb8d7536f67501a1f6dbd8ca2889def5f1c7",
        "87efddf2aa4e722e1ff662a3669b541d9e69bc63eedca5bfd91613942a2bcde1",
        "791b4cd9a7c655d5c78c8e448e878130c83979772107cce7918d3c2ce975cf7d",
        "af4c2a10c873956c69f3fbffea1a0c57062838f480c5e222a368cc010886e28e",
        "c8a9636e96bcd1d75f18338c879ca97da59b7d0eed1f2f4d465a94b6c42ba40e",
        "ca55f444a13d6cc4d4ec082f11b4552e1771baec79b8ae073fa4e220e14b4acf",
        "a697d201c795b0bee6c1951c5a4271e8853cc6021431a196d858d184a006ae1b",
        "e5c838dddfb6640fe14cb05f61238a31b880999754180c35712ecd5cc364cc18",
        "626a5d9a4f6114935259e794234deb5ae3334a2bff96d0b33a232cb58554d005",
        "5ab985e62329cee820a4e14b8822f203708679061f55751cfd30a6f84991253c",
        "aee9493f3d9fdace4601611d62567f0f3eba00d76bc285d300250d8b13ec419c",
        "d7d95d53bca2c706a36ea65adce77324366e1c82f78fe9c03a42fd44ae6d38f1",
        "9dbc31146af34e995eb655a10df72f3d84b4f45f2839758c3b8a440181be2c40",
        "50793f68641732fa93a6024b212a50838629586b2ecae8bc80b4f1643a21c52f",
        "081c9e8ad1d89d2e0dc6b64cab88f0ad54b8c81ed74f1b10283d2b1d8d582900",
        "93677941f71bd7b8646bc527cd8270590b4fd76f59cd29ac8975ada5c7135cf6",
    ));
    assert_eq!(noble_pk.len(), 1_312);
    assert_eq!(
        crypto.hash(HashType::Sha2_384, &noble_pk).unwrap(),
        expected_pk_sha384
    );

    let message = b"Pillowfort FIPS 204 ML-DSA-44 independent cross-implementation vector";
    let signature = crypto.sign(SignatureScheme::MLDSA44, message, &seed).unwrap();
    assert_eq!(signature.len(), 2_420);
    crypto
        .verify_signature(SignatureScheme::MLDSA44, message, &noble_pk, &signature)
        .expect("Rust ML-DSA-44 signature must verify under independently derived FIPS 204 public key");
    assert_eq!(
        crypto.verify_signature(SignatureScheme::MLDSA44, b"tampered", &noble_pk, &signature),
        Err(CryptoError::InvalidSignature)
    );

    assert_eq!(
        crypto.sign(SignatureScheme::MLDSA44, message, &[0u8; 31]),
        Err(CryptoError::InvalidLength)
    );
    assert_eq!(
        crypto.verify_signature(SignatureScheme::MLDSA44, message, &[0u8; 32], &signature),
        Err(CryptoError::InvalidLength)
    );
    assert_eq!(
        crypto.verify_signature(SignatureScheme::MLDSA44, message, &noble_pk, &[0u8; 64]),
        Err(CryptoError::InvalidLength)
    );
}
