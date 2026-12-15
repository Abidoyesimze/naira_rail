# Mainnet bytecode

NairaRail's wallets run on contracts that are already on Stellar mainnet,
plus one we deploy. These are the exact WASM files, so the tests in
`account/src/test.rs` (`on_mainnet_code`) run against what runs on mainnet.

| File | What | SHA-256 (= on-chain WASM hash) | On mainnet |
|---|---|---|---|
| `smart_account_v0_8_0.wasm` | OpenZeppelin v0.8.0 smart account, uploaded by the [smart-account kit](https://github.com/stellar/smart-account-kit) | `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1` | WASM hash; each wallet is a new instance of it |
| `spending_limit_v0_8_0.wasm` | OpenZeppelin v0.8.0 spending-limit policy (shared, no admin) | `9bc17db0a804d6c82231a268c43bac1413650ea92cac0022e0d0a3b66ddc8189` | `CDB2CVES2QMAL73US4EEAM43B4V3MBEP4K6I2UM7XZ25O4GGQE5CY3UG` |
| `recipient_guard_policy.wasm` | Our recipient-guard policy (OpenZeppelin v0.9.0-rc.1 source, `soroban contract build --optimize`) | `9605138a98a5cd0578fac02dff72a1248df62b3484756f63f2c466373335e56d` | `CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV` (deployed by NairaRail) |
| `bridge_guard_policy.wasm` | Our CCTP bridge-guard policy (`bridge-guard-policy/`, `soroban contract build --optimize`, stellar-cli 25.2.0) | `2e0ae5c8df8062a351f4e413036e75ad5b79e70c4be1a0476e181301d95eab51` | `CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO` (deployed by NairaRail) |

Owners sign with passkeys through the kit's WebAuthn verifier on mainnet,
`CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR`.

Fetched from mainnet with `soroban contract fetch` and checked against the
hashes above. To re-check: `sha256sum *.wasm`.

Why reuse: storing contract code on mainnet costs about 1 XLM per KB.
Reusing the kit's uploads leaves one 16 KB contract for us to deploy.
