import { expect, test } from 'bun:test';
import {
  Connection,
  Keypair,
  LoaderV3Program,
  PublicKey,
  TransactionMessage,
  V1_MESSAGE_PREFIX,
  VersionedTransaction,
} from '@solana/web3.js';
import vectors from '../../../doppler/tests/vectors.json' with { type: 'json' };
import { BUFFER_HEADER, HEADER, PROGRAMDATA_HEADER, PROGRAM_LEN } from '../../core/index.js';
import { DopplerClient } from '../src/index.js';

const V1_MAX_TRANSACTION_SIZE = 4096;

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fields = [
  { name: 'price', type: 'i64' },
  { name: 'conf', type: 'u64' },
  { name: 'expo', type: 'i32' },
] as const;
const value = { price: 17_234_000_000n, conf: 5_000_000n, expo: -8 };
const mockRent = (space: number) => BigInt(128 + space) * 2_575n;
const mockRpc = {
  getMinimumBalanceForRentExemption: async (space: number) => mockRent(space),
} as never;
const createWithSeedLamports = (data: ArrayBufferView) => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const seedLen = Number(view.getBigUint64(36, true));
  return view.getBigUint64(44 + seedLen, true);
};

test('the addresses, the update instruction and its v1 config match the vectors', async () => {
  await expect(DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: mockRpc, priorityFee: -1 })).rejects.toThrow('priorityFee');
  const d = await DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: mockRpc, priorityFee: 1_000 });
  expect([d.program.toString(), d.address.toString()]).toEqual([vectors.program, vectors.feed]);
  const { instruction: ix, config } = d.update(5, value).instruction();
  expect(ix.programId.toString()).toBe(vectors.program);
  expect(ix.keys.map((k) => [k.pubkey.toString(), k.isSigner, k.isWritable])).toEqual([
    [vectors.admin, true, false],
    [vectors.feed, false, true],
  ]);
  expect(hex(ix.data.subarray(8))).toBe(vectors.price.data.slice(16));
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
  const [admin, stranger] = await Promise.all([Keypair.generate(), Keypair.generate()]);
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: mockRpc, priorityFee: 1_000 });
  const { instructions, config } = await d.deploy().instructions();
  expect(instructions.length).toBe(7);
  expect(createWithSeedLamports(instructions[0]!.data)).toBe(mockRent(BUFFER_HEADER + d.feed.elf().length));
  expect(instructions[3]!.keys[1]!.pubkey.equals(d.program)).toBe(true);
  expect(createWithSeedLamports(instructions[3]!.data)).toBe(mockRent(PROGRAM_LEN));
  expect(instructions[5]!.keys.length).toBe(2);
  expect(instructions[6]!.keys[1]!.pubkey.equals(d.address)).toBe(true);
  expect(createWithSeedLamports(instructions[6]!.data)).toBe(mockRent(HEADER + d.feed.size));
  expect(config).toEqual({
    computeUnitLimit: 10_080,
    loadedAccountsDataSizeLimit: 9 * 64 + 21 + 37 + 17 + 40,
    priorityFeeLamports: 1_000n,
  });
  const message = new TransactionMessage({
    payerKey: d.admin,
    recentBlockhash: vectors.feed as never,
    instructions,
  }).compileToV1Message(config);
  expect(message.header.numRequiredSignatures).toBe(1);
  const tx = new VersionedTransaction(message);
  expect(tx.version).toBe(1);
  const serialized = tx.serialize();
  expect(serialized[0]).toBe(V1_MESSAGE_PREFIX);
  expect(serialized.length).toBeLessThanOrEqual(V1_MAX_TRANSACTION_SIZE);

  const offline = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: {} as never, priorityFee: 1_000 });
  const explicit = await offline.deploy().withRent(696).instructions();
  expect(createWithSeedLamports(explicit.instructions[0]!.data)).toBe(BigInt(128 + BUFFER_HEADER + offline.feed.elf().length) * 696n);
  expect(createWithSeedLamports(explicit.instructions[3]!.data)).toBe(BigInt(128 + PROGRAM_LEN) * 696n);
  expect(createWithSeedLamports(explicit.instructions[6]!.data)).toBe(BigInt(128 + HEADER + offline.feed.size) * 696n);
  const a = await offline.deploy().withRent(696).withPriorityFee(5_000).instructions();
  const b = await offline.deploy().withPriorityFee(5_000).withRent(696).instructions();
  expect(a).toEqual(b);
  expect(a.config.priorityFeeLamports).toBe(5_000n);
  expect(() => offline.deploy().withRent(-1)).toThrow('lamportsPerByte');
  expect(() => offline.deploy().withPriorityFee(-1)).toThrow('priorityFee');

  await expect(d.deploy().send(stranger)).rejects.toThrow(`expected admin ${admin.publicKey}, got ${stranger.address}`);
  await expect(d.update(1, value).send(stranger)).rejects.toThrow(`expected admin ${admin.publicKey}, got ${stranger.address}`);
});

const url = process.env.DOPPLER_RPC;
const ws = process.env.DOPPLER_WS;

test.skipIf(!url || !ws)('deploys, updates, reads and subscribes on a live cluster at the exact v1 limits', async () => {
  const rpc = new Connection(url!, { wsEndpoint: ws!, commitment: 'confirmed' });
  const admin = await Keypair.generate();
  await rpc.confirmTransaction(await rpc.requestAirdrop(admin.publicKey, 1_000_000_000));
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, priorityFee: 1 });
  const consumed = async (signature: string) =>
    (await rpc.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 }))?.meta?.computeUnitsConsumed;

  const funded = await rpc.getBalance(admin.publicKey);
  const { config: deployConfig } = await d.deploy().instructions();
  const deploy = await d.deploy().send(admin);
  const deployed = await rpc.getBalance(admin.publicKey);
  const [programRent, programdataRent, feedRent] = await Promise.all([
    rpc.getMinimumBalanceForRentExemption(PROGRAM_LEN),
    rpc.getMinimumBalanceForRentExemption(PROGRAMDATA_HEADER + d.feed.elf().length),
    rpc.getMinimumBalanceForRentExemption(HEADER + d.feed.size),
  ]);
  expect(funded - deployed).toBe(5_000n + (deployConfig.priorityFeeLamports ?? 0n) + programRent + programdataRent + feedRent);
  expect(await consumed(deploy)).toBe(BigInt(deployConfig.computeUnitLimit));
  const [programdata] = await PublicKey.findProgramAddress([d.program.toBytes()], LoaderV3Program.programId);
  const account = await rpc.getAccountInfo(programdata);
  expect([account?.data.length, account?.data[12]]).toEqual([45 + d.feed.elf().length, 0]);

  const controller = new AbortController();
  const readings = d.subscribe({ signal: controller.signal });
  const first = readings.next();
  await new Promise((r) => setTimeout(r, 500));
  const update = d.update(Date.now(), value);
  const { config: updateConfig } = update.instruction();
  const signature = await update.send(admin);
  expect(deployed - (await rpc.getBalance(admin.publicKey))).toBe(5_000n + (updateConfig.priorityFeeLamports ?? 0n));
  expect(await consumed(signature)).toBe(BigInt(updateConfig.computeUnitLimit));
  const reading = await d.read();
  expect(reading.value).toEqual(value);
  expect(reading.sequence).toBeGreaterThan(1_700_000_000_000);
  expect((await first).value).toEqual(reading);
  controller.abort();
  await expect(d.update(reading.sequence, value).send(admin)).rejects.toThrow();
}, 60_000);
