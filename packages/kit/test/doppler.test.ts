import { expect, test } from 'bun:test';
import {
  AccountRole,
  MAX_SUPPORTED_TRANSACTION_VERSION,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getTransactionEncoder,
  isTransactionWithinSizeLimit,
  lamports,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
} from '@solana/kit';
import { LOADER_V3_PROGRAM_ADDRESS } from '@solana-program/loader-v3';
import vectors from '../../../doppler/tests/vectors.json' with { type: 'json' };
import { BUFFER_HEADER, HEADER, PROGRAMDATA_HEADER, PROGRAM_LEN } from '../../core/index.js';
import { DopplerClient } from '../src/index.js';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fields = [
  { name: 'price', type: 'i64' },
  { name: 'conf', type: 'u64' },
  { name: 'expo', type: 'i32' },
] as const;
const value = { price: 17_234_000_000n, conf: 5_000_000n, expo: -8 };
const mockRent = (space: bigint) => (128n + space) * 2_575n;
const mockRpc = {
  getMinimumBalanceForRentExemption: (space: bigint) => ({ send: async () => lamports(mockRent(space)) }),
} as never;
const createWithSeedLamports = (data: ArrayBufferView) => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const seedLen = Number(view.getBigUint64(36, true));
  return view.getBigUint64(44 + seedLen, true);
};
const program = address(vectors.program);
const admin = address(vectors.admin);
const feed = address(vectors.feed);

test('the addresses, the update instruction and its v1 config match the vectors', async () => {
  await expect(DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: mockRpc, priorityFee: -1 })).rejects.toThrow('priorityFee');
  const d = await DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: mockRpc, priorityFee: 1_000 });
  expect([d.program, d.address]).toEqual([program, feed]);
  const { instruction: ix, config } = d.update(5, value).instruction();
  expect(ix.programAddress).toBe(program);
  expect(ix.accounts).toEqual([
    { address: admin, role: AccountRole.READONLY_SIGNER },
    { address: feed, role: AccountRole.WRITABLE },
  ]);
  expect(hex(ix.data!.subarray(8))).toBe(vectors.price.data.slice(16));
  expect(config).toEqual({
    computeUnitLimit: vectors.price.computeUnits,
    loadedAccountsDataSizeLimit: vectors.price.loadedBytes,
    priorityFeeLamports: 1_000n,
  });

  const boosted = d.update(5, value).withPriorityFee(5_000).instruction();
  expect(boosted.config.priorityFeeLamports).toBe(5_000n);

  const zeroFee = d.update(5, value).withPriorityFee(0).instruction();
  expect('priorityFeeLamports' in zeroFee.config).toBe(false);
  expect(() => d.update(5, value).withPriorityFee(-1)).toThrow('priorityFee');
});

test('deploy is one v1 transaction signed by the admin that ends immutable with the feed', async () => {
  const [admin, stranger] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: mockRpc, priorityFee: 1_000 });
  const { instructions, config } = await d.deploy().instructions(admin);
  expect(instructions.length).toBe(7);
  expect(createWithSeedLamports(instructions[0]!.data!)).toBe(mockRent(BigInt(BUFFER_HEADER + d.feed.elf().length)));
  expect(instructions[3]!.accounts![1]!.address).toBe(d.program);
  expect(createWithSeedLamports(instructions[3]!.data!)).toBe(mockRent(BigInt(PROGRAM_LEN)));
  expect(instructions[5]!.accounts!.length).toBe(2);
  expect(instructions[6]!.accounts![1]!.address).toBe(d.address);
  expect(createWithSeedLamports(instructions[6]!.data!)).toBe(mockRent(BigInt(HEADER + d.feed.size)));
  expect(config).toEqual({
    computeUnitLimit: 10_080,
    loadedAccountsDataSizeLimit: 9 * 64 + 21 + 37 + 17 + 40,
    priorityFeeLamports: 1_000n,
  });
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(admin, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: vectors.feed as Blockhash, lastValidBlockHeight: 0n }, m),
    (m) => setTransactionMessageConfig(config, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const transaction = compileTransaction(message);
  expect(Object.keys(transaction.signatures).length).toBe(1);
  expect(getTransactionEncoder().encode(transaction)[0]).toBe(0x81);
  expect(isTransactionWithinSizeLimit(transaction)).toBe(true);

  const offline = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: {} as never, priorityFee: 1_000 });
  const explicit = await offline.deploy().withRent(696).instructions(admin);
  expect(createWithSeedLamports(explicit.instructions[0]!.data!)).toBe(BigInt(128 + BUFFER_HEADER + offline.feed.elf().length) * 696n);
  expect(createWithSeedLamports(explicit.instructions[3]!.data!)).toBe(BigInt(128 + PROGRAM_LEN) * 696n);
  expect(createWithSeedLamports(explicit.instructions[6]!.data!)).toBe(BigInt(128 + HEADER + offline.feed.size) * 696n);
  const a = await offline.deploy().withRent(696).withPriorityFee(5_000).instructions(admin);
  const b = await offline.deploy().withPriorityFee(5_000).withRent(696).instructions(admin);
  expect(a).toEqual(b);
  expect(a.config.priorityFeeLamports).toBe(5_000n);
  expect(() => offline.deploy().withRent(-1)).toThrow('lamportsPerByte');
  expect(() => offline.deploy().withPriorityFee(-1)).toThrow('priorityFee');

  await expect(d.deploy().send(stranger)).rejects.toThrow(`expected admin ${admin.address}, got ${stranger.address}`);
  await expect(d.update(1, value).send(stranger)).rejects.toThrow(`expected admin ${admin.address}, got ${stranger.address}`);
});

const url = process.env.DOPPLER_RPC;
const ws = process.env.DOPPLER_WS;

test.skipIf(!url || !ws)('deploys, updates, reads and subscribes on a live cluster at the exact v1 limits', async () => {
  const rpc = createSolanaRpc(url!);
  const rpcSubscriptions = createSolanaRpcSubscriptions(ws!);
  const admin = await generateKeyPairSigner();
  const balance = async () => (await rpc.getBalance(admin.address).send()).value;
  await rpc.requestAirdrop(admin.address, lamports(1_000_000_000n)).send();
  while ((await balance()) === 0n) await new Promise((r) => setTimeout(r, 200));
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, priorityFee: 1 });
  const consumed = async (signature: Parameters<typeof rpc.getTransaction>[0]) =>
    (await rpc.getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION }).send())?.meta?.computeUnitsConsumed;

  const funded = await balance();
  const { config: deployConfig } = await d.deploy().instructions(admin);
  const deploy = await d.deploy().send(admin);
  const deployed = await balance();
  const minRent = (space: number) => rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
  const [programRent, programdataRent, feedRent] = await Promise.all([
    minRent(PROGRAM_LEN),
    minRent(PROGRAMDATA_HEADER + d.feed.elf().length),
    minRent(HEADER + d.feed.size),
  ]);
  expect(funded - deployed).toBe(5_000n + (deployConfig.priorityFeeLamports ?? 0n) + programRent + programdataRent + feedRent);
  expect(await consumed(deploy)).toBe(BigInt(deployConfig.computeUnitLimit));
  const [programdata] = await getProgramDerivedAddress({ programAddress: LOADER_V3_PROGRAM_ADDRESS, seeds: [getAddressEncoder().encode(d.program)] });
  const account = await fetchEncodedAccount(rpc, programdata);
  expect(account.exists && [account.data.length, account.data[12]]).toEqual([45 + d.feed.elf().length, 0]);

  const controller = new AbortController();
  const readings = d.subscribe(rpcSubscriptions, { signal: controller.signal });
  const first = readings.next();
  await new Promise((r) => setTimeout(r, 500));
  const update = d.update(Date.now(), value);
  const { config: updateConfig } = update.instruction();
  const signature = await update.send(admin);
  expect(deployed - (await balance())).toBe(5_000n + (updateConfig.priorityFeeLamports ?? 0n));
  expect(await consumed(signature)).toBe(BigInt(updateConfig.computeUnitLimit));
  const reading = await d.read();
  expect(reading.value).toEqual(value);
  expect(reading.sequence).toBeGreaterThan(1_700_000_000_000);
  expect((await first).value).toEqual(reading);
  controller.abort();
  await expect(d.update(reading.sequence, value).send(admin)).rejects.toThrow();
}, 60_000);
