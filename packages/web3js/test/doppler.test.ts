import { expect, test } from 'bun:test';
import { Connection, Keypair, LoaderV3Program, PublicKey, VersionedTransaction } from '@solana/web3.js';
import vectors from '../../../doppler/tests/vectors.json' with { type: 'json' };
import { HEADER, PROGRAMDATA_HEADER, PROGRAM_LEN, V1_TRANSACTION_SIZE_LIMIT } from '../../core/index.js';
import { DopplerClient } from '../src/index.js';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fields = [
  { name: 'price', type: 'i64' },
  { name: 'conf', type: 'u64' },
  { name: 'expo', type: 'i32' },
] as const;
const value = { price: 17_234_000_000n, conf: 5_000_000n, expo: -8 };
const noRpc = {} as never;
const rentRpc = {
  getMinimumBalanceForRentExemption: async () => 1_000_000,
} as unknown as Connection;

test('the addresses, the update instruction and its budget match the vectors', async () => {
  const d = await DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: noRpc, unitPrice: 1000 });
  expect([d.program.toString(), d.address.toString()]).toEqual([vectors.program, vectors.feed]);
  const { instruction: ix, budget } = d.update(5, value).instruction();
  expect(ix.programId.toString()).toBe(vectors.program);
  expect(ix.keys.map((k) => [k.pubkey.toString(), k.isSigner, k.isWritable])).toEqual([
    [vectors.admin, true, false],
    [vectors.feed, false, true],
  ]);
  expect(hex(ix.data.subarray(8))).toBe(vectors.price.data.slice(16));
  expect(budget).toEqual({
    computeUnits: vectors.price.computeUnits,
    loadedBytes: vectors.price.loadedBytes,
    priorityFee: BigInt(vectors.price.priorityFee),
    lamports: BigInt(vectors.price.lamports),
  });
});

test('send emits v1 update and deploy transactions with the budget in the message', async () => {
  const admin = await Keypair.generate();
  const sent: Uint8Array[] = [];
  const rpc = {
    getLatestBlockhash: async () => ({ blockhash: vectors.feed, lastValidBlockHeight: 1n }),
    getMinimumBalanceForRentExemption: async () => 1_000_000,
    sendRawTransaction: async (transaction: Uint8Array) => {
      sent.push(transaction);
      return 'signature';
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, unitPrice: 1000 });

  await d.update(5, value).send([admin]);
  await d.deploy().send([admin]);

  expect(sent).toHaveLength(2);
  expect(sent[1]!.length).toBeLessThanOrEqual(V1_TRANSACTION_SIZE_LIMIT);
  const decode = (wire: Uint8Array) => {
    const transaction = VersionedTransaction.deserialize(wire);
    expect(transaction.version).toBe(1);
    const message = transaction.message;
    if (message.version !== 1) throw new Error('expected transaction v1');
    return message;
  };
  const update = decode(sent[0]!);
  expect(update.transactionConfig).toEqual({ computeUnitLimit: 25, loadedAccountsDataSizeLimit: 725, priorityFeeLamports: 1n });
  expect(update.compiledInstructions).toHaveLength(1);
  expect(update.staticAccountKeys[update.compiledInstructions[0]!.programIdIndex]!.toString()).toBe(d.program.toString());

  const deploy = decode(sent[1]!);
  expect(deploy.transactionConfig).toEqual({ computeUnitLimit: 10_080, loadedAccountsDataSizeLimit: 691, priorityFeeLamports: 11n });
  expect(deploy.compiledInstructions).toHaveLength(7);
});

test('deploy is one transaction signed by the admin that ends immutable with the feed', async () => {
  const [admin, stranger] = await Promise.all([Keypair.generate(), Keypair.generate()]);
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: rentRpc, unitPrice: 1000 });
  const { instructions, budget } = await d.deploy().instructions();
  expect(instructions.length).toBe(7);
  expect(instructions[3]!.keys[1]!.pubkey.equals(d.program)).toBe(true);
  expect(instructions[5]!.keys.length).toBe(2);
  expect(instructions[6]!.keys[1]!.pubkey.equals(d.address)).toBe(true);
  expect(budget).toEqual({
    computeUnits: 10_080,
    loadedBytes: 9 * 64 + 21 + 37 + 17 + 40,
    priorityFee: 11n,
    lamports: 5_011n,
  });
  await expect(d.deploy().send([stranger])).rejects.toThrow(`${admin.publicKey} must sign`);
  await expect(d.update(1, value).send([stranger])).rejects.toThrow(`${admin.publicKey} must sign`);
});

const url = process.env.DOPPLER_RPC;
const ws = process.env.DOPPLER_WS;

test.skipIf(!url || !ws)('deploys, updates, reads and subscribes on a live cluster at the priced budgets', async () => {
  const rpc = new Connection(url!, { wsEndpoint: ws!, commitment: 'confirmed' });
  const admin = await Keypair.generate();
  await rpc.confirmTransaction(await rpc.requestAirdrop(admin.publicKey, 1_000_000_000));
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, unitPrice: 1 });
  const consumed = async (signature: string) =>
    (await rpc.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 }))?.meta?.computeUnitsConsumed;

  const funded = await rpc.getBalance(admin.publicKey);
  const { budget } = await d.deploy().instructions();
  const deploy = await d.deploy().send([admin]);
  const deployed = await rpc.getBalance(admin.publicKey);
  const rent = (
    await Promise.all([
      rpc.getMinimumBalanceForRentExemption(PROGRAM_LEN),
      rpc.getMinimumBalanceForRentExemption(PROGRAMDATA_HEADER + d.feed.elf().length),
      rpc.getMinimumBalanceForRentExemption(HEADER + d.feed.size),
    ])
  ).reduce((sum, value) => sum + value, 0n);
  expect(funded - deployed).toBe(budget.lamports + rent);
  expect(await consumed(deploy)).toBe(BigInt(budget.computeUnits));
  const [programdata] = await PublicKey.findProgramAddress([d.program.toBytes()], LoaderV3Program.programId);
  const account = await rpc.getAccountInfo(programdata);
  expect([account?.data.length, account?.data[12]]).toEqual([45 + d.feed.elf().length, 0]);

  const controller = new AbortController();
  const readings = d.subscribe({ signal: controller.signal });
  const first = readings.next();
  await new Promise((r) => setTimeout(r, 500));
  const update = d.update(Date.now(), value);
  const signature = await update.send([admin]);
  expect(deployed - (await rpc.getBalance(admin.publicKey))).toBe(update.instruction().budget.lamports);
  expect(await consumed(signature)).toBe(BigInt(update.instruction().budget.computeUnits));
  const reading = await d.read();
  expect(reading.value).toEqual(value);
  expect(reading.sequence).toBeGreaterThan(1_700_000_000_000);
  expect((await first).value).toEqual(reading);
  controller.abort();
  await expect(d.update(reading.sequence, value).send([admin])).rejects.toThrow();
}, 60_000);
