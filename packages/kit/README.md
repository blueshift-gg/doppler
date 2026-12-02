# @blueshift-gg/doppler-kit

[Doppler](https://github.com/blueshift-gg/doppler) feeds for `@solana/kit`: load, deploy, update,
read, subscribe.

```ts
import { DopplerClient } from '@blueshift-gg/doppler-kit';

const doppler = await DopplerClient.load({ admin, seed: 'SOL/USD', fields }, { rpc, unitPrice: 1_000 });
await doppler.deploy().send([admin]);
await doppler.update(Date.now(), { price: 17_234_000_000n, conf: 5_000_000n, expo: -8 }).send([admin]);
const { sequence, value } = await doppler.read();
for await (const reading of doppler.subscribe(rpcSubscriptions, { signal })) { /* ... */ }
const { instruction, budget } = doppler.update(Date.now(), value).instruction();
const { instructions } = await doppler.deploy().instructions([admin]);
```

Every `send` builds a transaction v1 (SIMD-0385); the limits and priority fee are in the message
config, not in compute-budget instructions. The validator and RPC nodes need Agave 4.2.2 or newer
(surfpool 1.8.0 or newer locally).

Peer dependencies: `@solana/kit`, `@solana-program/loader-v3`, `@solana-program/system`.
The full guide is in the repository README.
