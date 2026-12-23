# Pillowfort OpenMLS memory-storage patch

This directory is the `openmls_memory_storage` 0.7.0 crate published from
OpenMLS commit `b6ba93c45caede1161d2397e1d346b819ba53d1c`. The original crates.io archive
has SHA-256 checksum
`ee9949127e387f0d9e890421606a55086aac1c78adbd3d4eaec7fa5127f296cc`.

Pillowfort's WASM adapter patches the in-memory backend to wipe serialized keys,
values, replaced records, deleted records, prefix-swept records, and temporary
serialized lists before their allocations are released. The upstream backend
drops those `Vec<u8>` allocations without clearing them, which leaves prior MLS
epoch/message secrets recoverable by scanning reusable WebAssembly linear memory
after a key update. Erasure uses `zeroize` so release-mode dead-store
elimination cannot remove the clears, and secret-bearing JSON growth wipes each
predecessor allocation via `WipedJsonWriter`.

The patch deliberately does not change the storage schema or OpenMLS trait
behavior. `crypto/openmls-wasm/tests/hpke_pq_suite.rs` and
`test/openmls-wasm-zeroization.test.ts` verify ciphersuite behavior and the
erasure boundary.
