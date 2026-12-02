import { expect, test } from 'bun:test';
import {
  AccountRole,
  address,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  lamports,
} from '@solana/kit';
import { LOADER_V3_PROGRAM_ADDRESS } from '@solana-program/loader-v3';
import vectors from '../../../doppler/tests/vectors.json' with { type: 'json' };
import { HEADER, PROGRAMDATA_HEADER, PROGRAM_LEN, V1_TRANSACTION_SIZE_LIMIT } from '../../core/index.js';
import { DopplerClient } from '../src/index.js';
import type { DopplerRpc } from '../src/index.js';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fields = [
  { name: 'price', type: 'i64' },
  { name: 'conf', type: 'u64' },
  { name: 'expo', type: 'i32' },
] as const;
const value = { price: 17_234_000_000n, conf: 5_000_000n, expo: -8 };
const noRpc = {} as never;
const rentRpc = {
  getMinimumBalanceForRentExemption: () => ({ send: async () => 1_000_000n }),
} as unknown as DopplerRpc;
const program = address(vectors.program);
const admin = address(vectors.admin);
const feed = address(vectors.feed);

test('the addresses, the update instruction and its budget match the vectors', async () => {
  const d = await DopplerClient.load({ admin: vectors.admin, seed: vectors.seed, fields }, { rpc: noRpc, unitPrice: 1000 });
  expect([d.program, d.address]).toEqual([program, feed]);
  const { instruction: ix, budget } = d.update(5, value).instruction();
  expect(ix.programAddress).toBe(program);
  expect(ix.accounts).toEqual([
    { address: admin, role: AccountRole.READONLY_SIGNER },
    { address: feed, role: AccountRole.WRITABLE },
  ]);
  expect(hex(ix.data!.subarray(8))).toBe(vectors.price.data.slice(16));
  expect(budget).toEqual({
    computeUnits: vectors.price.computeUnits,
    loadedBytes: vectors.price.loadedBytes,
    priorityFee: BigInt(vectors.price.priorityFee),
    lamports: BigInt(vectors.price.lamports),
  });
});

test('send emits v1 update and deploy messages with the budget in the message', async () => {
  const admin = await generateKeyPairSigner();
  const sent: string[] = [];
  const rpc = {
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: vectors.feed, lastValidBlockHeight: 1n } }) }),
    getMinimumBalanceForRentExemption: () => ({ send: async () => 1_000_000n }),
    sendTransaction: (transaction: string) => {
      sent.push(transaction);
      return { send: async () => 'signature' };
    },
    getSignatureStatuses: () => ({ send: async () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }) }),
    getBlockHeight: () => ({ send: async () => 1n }),
  } as unknown as DopplerRpc;
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, unitPrice: 1000 });

  await d.update(5, value).send([admin]);
  await d.deploy().send([admin]);

  expect(sent).toHaveLength(2);
  expect(getBase64Encoder().encode(sent[1]!).length).toBeLessThanOrEqual(V1_TRANSACTION_SIZE_LIMIT);
  const decode = (encoded: string) => {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(encoded));
    expect(transaction.messageBytes[0]).toBe(0x81);
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    expect(message.version).toBe(1);
    if (message.version !== 1) throw new Error('expected transaction v1');
    return message;
  };
  const update = decode(sent[0]!);
  expect(update.configValues).toEqual([
    { kind: 'u64', value: 1n },
    { kind: 'u32', value: 25 },
    { kind: 'u32', value: 725 },
  ]);
  expect(update.numInstructions).toBe(1);
  expect(update.staticAccounts[update.instructionHeaders[0]!.programAccountIndex]).toBe(d.program);

  const deploy = decode(sent[1]!);
  expect(deploy.configValues).toEqual([
    { kind: 'u64', value: 11n },
    { kind: 'u32', value: 10_080 },
    { kind: 'u32', value: 691 },
  ]);
  expect(deploy.numInstructions).toBe(7);
});

test('deploy is one transaction signed by the admin that ends immutable with the feed', async () => {
  const [admin, stranger] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc: rentRpc, unitPrice: 1000 });
  const { instructions, budget } = await d.deploy().instructions([admin]);
  expect(instructions.length).toBe(7);
  expect(instructions[3]!.accounts![1]!.address).toBe(d.program);
  expect(instructions[5]!.accounts!.length).toBe(2);
  expect(instructions[6]!.accounts![1]!.address).toBe(d.address);
  expect(budget).toEqual({
    computeUnits: 10_080,
    loadedBytes: 9 * 64 + 21 + 37 + 17 + 40,
    priorityFee: 11n,
    lamports: 5_011n,
  });
  await expect(d.deploy().send([stranger])).rejects.toThrow(`${admin.address} must sign`);
  await expect(d.update(1, value).send([stranger])).rejects.toThrow(`${admin.address} must sign`);
});

const url = process.env.DOPPLER_RPC;
const ws = process.env.DOPPLER_WS;

test.skipIf(!url || !ws)('deploys, updates, reads and subscribes on a live cluster at the priced budgets', async () => {
  const rpc = createSolanaRpc(url!);
  const rpcSubscriptions = createSolanaRpcSubscriptions(ws!);
  const admin = await generateKeyPairSigner();
  const balance = async () => (await rpc.getBalance(admin.address).send()).value;
  await rpc.requestAirdrop(admin.address, lamports(1_000_000_000n)).send();
  while ((await balance()) === 0n) await new Promise((r) => setTimeout(r, 200));
  const d = await DopplerClient.load({ admin: admin.address, seed: 'SOL/USD', fields }, { rpc, unitPrice: 1 });
  const consumed = async (signature: Parameters<typeof rpc.getTransaction>[0]) =>
    (await rpc.getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 }).send())?.meta?.computeUnitsConsumed;

  const funded = await balance();
  const { budget } = await d.deploy().instructions([admin]);
  const deploy = await d.deploy().send([admin]);
  const deployed = await balance();
  const rent = (
    await Promise.all([
      rpc.getMinimumBalanceForRentExemption(BigInt(PROGRAM_LEN)).send(),
      rpc.getMinimumBalanceForRentExemption(BigInt(PROGRAMDATA_HEADER + d.feed.elf().length)).send(),
      rpc.getMinimumBalanceForRentExemption(BigInt(HEADER + d.feed.size)).send(),
    ])
  ).reduce((sum, value) => sum + value, 0n);
  expect(funded - deployed).toBe(budget.lamports + rent);
  expect(await consumed(deploy)).toBe(BigInt(budget.computeUnits));
  const [programdata] = await getProgramDerivedAddress({ programAddress: LOADER_V3_PROGRAM_ADDRESS, seeds: [getAddressEncoder().encode(d.program)] });
  const account = await fetchEncodedAccount(rpc, programdata);
  expect(account.exists && [account.data.length, account.data[12]]).toEqual([45 + d.feed.elf().length, 0]);

  const controller = new AbortController();
  const readings = d.subscribe(rpcSubscriptions, { signal: controller.signal });
  const first = readings.next();
  await new Promise((r) => setTimeout(r, 500));
  const update = d.update(Date.now(), value);
  const signature = await update.send([admin]);
  expect(deployed - (await balance())).toBe(update.instruction().budget.lamports);
  expect(await consumed(signature)).toBe(BigInt(update.instruction().budget.computeUnits));
  const reading = await d.read();
  expect(reading.value).toEqual(value);
  expect(reading.sequence).toBeGreaterThan(1_700_000_000_000);
  expect((await first).value).toEqual(reading);
  controller.abort();
  await expect(d.update(reading.sequence, value).send([admin])).rejects.toThrow();
}, 60_000);
