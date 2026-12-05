// @solana/kit client for Doppler feeds: `load` a manifest, `deploy` once, then `update`, `read`, `subscribe`.

import { BUFFER_HEADER, BUFFER_SEED, FEED_SEED, Feed, HEADER, PROGRAM_LEN, rentFor, toU64 } from '../../core/index.js';
import type { Field, FieldLike, Manifest, Payload, Reading, TransactionConfig } from '../../core/index.js';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createAddressWithSeed,
  createTransactionMessage,
  fetchEncodedAccount,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  lamports,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit';
import type {
  AccountNotificationsApi,
  Address,
  GetAccountInfoApi,
  GetBlockHeightApi,
  GetLatestBlockhashApi,
  GetMinimumBalanceForRentExemptionApi,
  GetSignatureStatusesApi,
  Instruction,
  Lamports,
  Rpc,
  RpcSubscriptions,
  SendTransactionApi,
  Signature,
  TransactionSigner,
  V1TransactionConfig,
} from '@solana/kit';
import {
  LOADER_V3_PROGRAM_ADDRESS,
  getDeployWithMaxDataLenInstruction,
  getInitializeBufferInstruction,
  getSetAuthorityInstruction,
  getWriteInstruction,
} from '@solana-program/loader-v3';
import { getCreateAccountWithSeedInstruction } from '@solana-program/system';

export type { Feed, Field, FieldLike, Manifest, Payload, Reading, TransactionConfig, Ty } from '../../core/index.js';

export type DopplerRpc = Rpc<
  GetAccountInfoApi &
    GetLatestBlockhashApi &
    GetMinimumBalanceForRentExemptionApi &
    SendTransactionApi &
    GetSignatureStatusesApi &
    GetBlockHeightApi
>;
/** `priorityFee` is the total v1 priority fee in lamports (default `0`), validated as a `u64` and converted to `bigint`. */
export type SendOptions = { rpc: DopplerRpc; priorityFee?: number | bigint };
/** The raw update instruction, which the admin signs, and its v1 transaction config. */
export type UpdateInstruction = { instruction: Instruction; config: TransactionConfig };
/**
 * The raw deploy instructions and their v1 transaction config: create and fill the buffer, create
 * the program, deploy it immutable, create the feed. The admin pays and is the only signer.
 */
export type DeployInstructions = { instructions: Instruction[]; config: TransactionConfig };

function expectAdmin(signer: TransactionSigner, admin: Address): void {
  if (signer.address !== admin) throw new Error(`expected admin ${admin}, got ${signer.address}`);
}

/** The loader takes any third account as the new authority; the generated client fills the omitted one with its own address. */
function immutable<T extends Instruction>(setAuthority: T): T {
  return { ...setAuthority, accounts: setAuthority.accounts?.slice(0, 2) };
}

async function send(
  rpc: DopplerRpc,
  payer: TransactionSigner,
  instructions: readonly Instruction[],
  config: V1TransactionConfig,
): Promise<Signature> {
  const { value: lifetime } = await rpc.getLatestBlockhash().send();
  const transactionMessage = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => setTransactionMessageConfig(config, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const transaction = await signTransactionMessageWithSigners(transactionMessage);
  const signature = getSignatureFromTransaction(transaction);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: 'base64' }).send();
  for (;;) {
    const { value: [status] } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return signature;
    if ((await rpc.getBlockHeight().send()) > lifetime.lastValidBlockHeight) throw new Error(`transaction ${signature} expired`);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

/** One program, one admin, one payload layout, one feed account, one way to send. */
export class DopplerClient<F extends readonly FieldLike[] = readonly Field[]> {
  /** `createWithSeed(admin, seed, loader)`. */
  readonly program: Address;
  readonly admin: Address;
  /** The feed account. */
  readonly address: Address;

  private constructor(
    readonly feed: Feed<F>,
    public options: SendOptions,
  ) {
    this.program = address(feed.program);
    this.admin = address(feed.admin);
    this.address = address(feed.address);
  }

  static async load<const F extends readonly FieldLike[]>(manifest: Manifest<F>, options: SendOptions): Promise<DopplerClient<F>> {
    const priorityFee = toU64(options.priorityFee ?? 0, 'priorityFee');
    return new DopplerClient(await Feed.load(manifest), { ...options, priorityFee });
  }

  get manifest(): Manifest<F> {
    return this.feed.manifest;
  }

  /** Return a client with a different default v1 priority fee in lamports (`u64`). */
  withPriorityFee(fee: number | bigint): DopplerClient<F> {
    const priorityFee = toU64(fee, 'priorityFee');
    return new DopplerClient(this.feed, { ...this.options, priorityFee });
  }

  deploy(): Deploy<F> {
    return new Deploy(this);
  }

  /** `sequence` is any strictly increasing u64; unix milliseconds, `Date.now()`, is the convention. */
  update(sequence: number | bigint, value: Payload<F>): Update<F> {
    return new Update(this, sequence, value);
  }

  async read(): Promise<Reading<Payload<F>>> {
    const account = await fetchEncodedAccount(this.options.rpc, this.address);
    if (!account.exists) throw new Error(`no feed account at ${this.address}`);
    return this.feed.decode(account.data, account.programAddress);
  }

  /** Every confirmed write to the feed, until `signal` aborts or the loop breaks. */
  async *subscribe(
    rpcSubscriptions: RpcSubscriptions<AccountNotificationsApi>,
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<Reading<Payload<F>>> {
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();

    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const notifications = await rpcSubscriptions
        .accountNotifications(this.address, { encoding: 'base64' })
        .subscribe({ abortSignal: controller.signal });
      for await (const { value } of notifications) {
        yield this.feed.decode(getBase64Encoder().encode(value.data[0]), value.owner);
      }
    } finally {
      controller.abort();
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

export class Update<F extends readonly FieldLike[]> {
  constructor(
    private readonly doppler: DopplerClient<F>,
    readonly sequence: number | bigint,
    readonly value: Payload<F>,
  ) {}

  /** Override the total v1 priority fee in lamports (`u64`) for this update. */
  withPriorityFee(fee: number | bigint): Update<F> {
    return new Update(this.doppler.withPriorityFee(fee), this.sequence, this.value);
  }

  /** The raw instruction and its v1 transaction config, for your own transaction. */
  instruction(): UpdateInstruction {
    const d = this.doppler;
    return {
      instruction: {
        programAddress: d.program,
        accounts: [
          { address: d.admin, role: AccountRole.READONLY_SIGNER },
          { address: d.address, role: AccountRole.WRITABLE },
        ],
        data: d.feed.encode(this.sequence, this.value),
      },
      config: d.feed.updateConfig(d.options.priorityFee),
    };
  }

  /** Exact v1 limits, signed by the admin, who pays, confirmed. */
  async send(admin: TransactionSigner): Promise<Signature> {
    const d = this.doppler;
    expectAdmin(admin, d.admin);
    const { instruction, config } = this.instruction();
    return send(d.options.rpc, admin, [instruction], config);
  }
}

export class Deploy<F extends readonly FieldLike[]> {
  private lamportsPerByte: bigint | undefined;

  constructor(private readonly doppler: DopplerClient<F>) {}

  /** Use an explicit `lamportsPerByte` (`u64`) rent rate (SIMD-0194 / SIMD-0437) instead of querying RPC. */
  withRent(lamportsPerByte: number | bigint): Deploy<F> {
    const next = new Deploy(this.doppler);
    next.lamportsPerByte = toU64(lamportsPerByte, 'lamportsPerByte');
    return next;
  }

  /** Override the total v1 priority fee in lamports (`u64`) for this deploy. */
  withPriorityFee(fee: number | bigint): Deploy<F> {
    const next = new Deploy(this.doppler.withPriorityFee(fee));
    next.lamportsPerByte = this.lamportsPerByte;
    return next;
  }

  /**
   * The raw instructions and their v1 transaction config, for your own transaction. The program
   * and the buffer are seeded accounts of the admin, so nothing but the admin signs.
   */
  async instructions(admin: TransactionSigner): Promise<DeployInstructions> {
    const d = this.doppler;
    expectAdmin(admin, d.admin);
    const elf = d.feed.elf();
    const loader = LOADER_V3_PROGRAM_ADDRESS;
    const buffer = await createAddressWithSeed({ baseAddress: admin.address, programAddress: loader, seed: BUFFER_SEED });
    const [programdata] = await getProgramDerivedAddress({ programAddress: loader, seeds: [getAddressEncoder().encode(d.program)] });
    const bufferLen = BUFFER_HEADER + elf.length;
    const feedLen = HEADER + d.feed.size;
    const rent = (space: number): Promise<Lamports> | Lamports =>
      this.lamportsPerByte !== undefined
        ? lamports(rentFor(space, this.lamportsPerByte))
        : d.options.rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
    const [bufferLamports, programLamports, feedLamports] = await Promise.all([
      rent(bufferLen),
      rent(PROGRAM_LEN),
      rent(feedLen),
    ]);
    const create = (newAccount: Address, seed: string, amount: Lamports, space: number, programAddress: Address) =>
      getCreateAccountWithSeedInstruction({ payer: admin, newAccount, base: admin.address, seed, amount, space, programAddress });
    return {
      instructions: [
        create(buffer, BUFFER_SEED, bufferLamports, bufferLen, loader),
        getInitializeBufferInstruction({ sourceAccount: buffer, bufferAuthority: admin.address }),
        getWriteInstruction({ bufferAccount: buffer, bufferAuthority: admin, offset: 0, bytes: elf }),
        create(d.program, d.manifest.seed, programLamports, PROGRAM_LEN, loader),
        getDeployWithMaxDataLenInstruction({
          payerAccount: admin,
          programDataAccount: programdata,
          programAccount: d.program,
          bufferAccount: buffer,
          authority: admin,
          maxDataLen: elf.length,
        }),
        immutable(getSetAuthorityInstruction({ bufferOrProgramDataAccount: programdata, currentAuthority: admin })),
        create(d.address, FEED_SEED, feedLamports, feedLen, d.program),
      ],
      config: d.feed.deployConfig(d.options.priorityFee),
    };
  }

  /** Exact v1 limits, one transaction: writes the program, deploys it immutable, and creates the feed account. The admin signs and pays. */
  async send(admin: TransactionSigner): Promise<Signature> {
    const d = this.doppler;
    const { instructions, config } = await this.instructions(admin);
    return send(d.options.rpc, admin, instructions, config);
  }
}
