# Doppler accounting

Doppler has four separate ledgers. They are easy to confuse because they all describe “size”, but
they answer different questions.

## 1. Program compute units

`doppler::update_cu(payload_size)` predicts the generated program's own CU cost.

```text
chunks = payload_size / 8 + popcount(payload_size % 8)

if chunks < 6:
    CU = 19 + 2 * chunks
else:
    CU = 21 + max(10, (8 + payload_size) / 250)
```

The generated program copies in 8-, 4-, 2- and 1-byte load/store pairs until six chunks, then uses
one `sol_memcpy_` call. A deploy also runs system and loader instructions:

```text
3 * 150  system create_account
1 * 150  loader create_account CPI
4 * 2370 loader-v3 instructions
= 10,080 CU
```

The v1 message config uses these as the compute-unit limit. There are no ComputeBudget instructions
to add 150 CU each.

## 2. Loaded account data size

SIMD-0186 counts every account loaded at transaction start:

```text
64 bytes of account metadata + account data length
```

An upgradeable-loader program also counts its programdata account:

```text
64 + programdata.data.len()
```

For a `u64` update:

| Account | Size |
|---|---:|
| admin / fee payer | 64 |
| feed | 64 + 16 = 80 |
| program | 64 + 36 = 100 |
| programdata | 64 + 45 + 328 = 437 |
| **total** | **681** |

For a `Price` update the total is 725. That total is `Budget.loaded_bytes`, and it is written
directly to the v1 `loadedAccountsDataSizeLimit`.

For a deploy, the buffer/program/programdata/feed accounts do not exist at load time, so they should
contribute 0. The budget uses 691 as a conservative upper bound; the cost model rounds to 32 KiB
pages, so 435, 627 and 691 all cost the same 8 CU. The extra bytes are safe headroom, not a bill.

A custom transaction with a different fee payer must add another 64 bytes for that account.

## 3. v1 message config and fees

```text
computeUnitLimit            = Budget.compute_units
loadedAccountsDataSizeLimit = Budget.loaded_bytes
priorityFeeLamports         = ceil(unit_price * compute_units / 1e6)
```

`unit_price` is micro-lamports per compute unit. The v1 priority fee is a total, not a per-CU price.

```text
lamports = 5,000 per signature + priority_fee
```

At `unit_price = 1_000`:

| Operation | CU limit | Loaded limit | Priority fee | Fee |
|---|---:|---:|---:|---:|
| `u64` update | 21 | 681 | 1 | 5,001 |
| `Price` update | 25 | 725 | 1 | 5,001 |
| Deploy | 10,080 | 691 | 11 | 5,011 |

`Budget.lamports` is the network fee only. It does not include rent.

## 4. Rent

Rent uses a different per-account overhead from loaded data:

```text
rent_exempt(bytes) = (128 + bytes) * lamports_per_byte
```

The 128 is the rent storage overhead; the 64 above is SIMD-0186 loaded-data metadata.

The SDK queries `getMinimumBalanceForRentExemption` for the buffer, program and feed. The loader
funds programdata during deploy. At the 5,080 lamports/byte rate measured on Surfpool 1.8.0
(SIMD-0437 step 2), a `Price` deploy creates:

| Account | Data size | Rent |
|---|---:|---:|
| buffer | 37 + 360 = 397 | 2,667,000 |
| program | 36 | 833,120 |
| feed | 8 + 20 = 28 | 792,480 |
| programdata | 45 + 360 = 405 | 2,707,640 |
| **total rent** | | **7,000,240** |

The buffer is temporary; its rent is recycled into programdata. The net deploy cost is:

```text
program rent       833,120
feed rent          792,480
programdata rent 2,707,640
transaction fee      5,011
----------------------------
total            4,338,251 lamports
```

Rent is a network parameter. Production code asks the cluster for the current minimum instead of
assuming a rate.

## Worked examples

`u64` update:

```text
CU          = 21
loadedBytes = 681
fee         = 5,000 + ceil(1,000 * 21 / 1e6) = 5,001
```

`Price` update:

```text
CU          = 25
loadedBytes = 725
fee         = 5,000 + ceil(1,000 * 25 / 1e6) = 5,001
```

`Price` deploy:

```text
CU          = 10,080
loadedBytes = 691
fee         = 5,000 + ceil(1,000 * 10,080 / 1e6) = 5,011
rent        = 7,000,240
total cost  = 4,338,251
```
