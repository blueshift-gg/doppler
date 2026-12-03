// @solana/web3.js 3 client for Doppler feeds: `load` a manifest, `deploy` once, then `update`, `read`, `subscribe`.

import { BUFFER_HEADER, BUFFER_SEED, FEED_SEED, Feed, HEADER, PROGRAM_LEN, rentFor, toU64 } from '../../core/index.js';
import type { Field, FieldLike, Manifest, Payload, Reading, TransactionConfig } from '../../core/index.js';
import {
  Connection,
  LoaderV3Program,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { Signer, TransactionSignature, V1TransactionConfig } from '@solana/web3.js';

export type { Feed, Field, FieldLike, Manifest, Payload, Reading, TransactionConfig, Ty } from '../../core/index.js';

/** `priorityFee` is the total v1 priority fee in lamports (default `0`), validated as a `u64` and converted to `bigint`. */
export type SendOptions = { rpc: Connection; priorityFee?: number | bigint };
/** The raw update instruction, which the admin signs, and its v1 transaction config. */
export type UpdateInstruction = { instruction: TransactionInstruction; config: TransactionConfig };
/**
 * The raw deploy instructions and their v1 transaction config: create and fill the buffer, create
 * the program, deploy it immutable, create the feed. The admin pays and is the only signer.
 */
export type DeployInstructions = { instructions: TransactionInstruction[]; config: TransactionConfig };

function expectAdmin(signer: Signer, admin: PublicKey): void {
  if (signer.address !== admin.toString()) throw new Error(`expected admin ${admin}, got ${signer.address}`);
}

/** The loader takes any third account as the new authority; the generated client fills the omitted one with its own address. */
function immutable(setAuthority: TransactionInstruction): TransactionInstruction {
  setAuthority.keys.splice(2);
  return setAuthority;
}

async function send(
  rpc: Connection,
  payer: Signer,
  instructions: TransactionInstruction[],
  config: V1TransactionConfig,
): Promise<TransactionSignature> {
  const lifetime = await rpc.getLatestBlockhash();
  const message = new TransactionMessage({
    payerKey: new PublicKey(payer.address),
    recentBlockhash: lifetime.blockhash,
    instructions,
  }).compileToV1Message(config);
  const transaction = new VersionedTransaction(message);
  await transaction.sign([payer], { lastValidBlockHeight: lifetime.lastValidBlockHeight });
  const signature = await rpc.sendRawTransaction(transaction.serialize());
  const { value } = await rpc.confirmTransaction({ signature, ...lifetime });
  if (value.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(value.err)}`);
  return signature;
}

/** One program, one admin, one payload layout, one feed account, one way to send. */
export class DopplerClient<F extends readonly FieldLike[] = readonly Field[]> {
  /** `createWithSeed(admin, seed, loader)`. */
  readonly program: PublicKey;
  readonly admin: PublicKey;
  /** The feed account. */
  readonly address: PublicKey;

  private constructor(
    readonly feed: Feed<F>,
    public options: SendOptions,
  ) {
    this.program = new PublicKey(feed.program);
    this.admin = new PublicKey(feed.admin);
    this.address = new PublicKey(feed.address);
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
    const account = await this.options.rpc.getAccountInfo(this.address);
    if (!account) throw new Error(`no feed account at ${this.address}`);
    return this.feed.decode(account.data, account.owner.toString());
  }

  /** Every confirmed write to the feed, until `signal` aborts or the loop breaks. */
  async *subscribe({ signal }: { signal?: AbortSignal } = {}): AsyncGenerator<Reading<Payload<F>>> {
    const rpc = this.options.rpc;
    const queue: { data: Uint8Array; owner: string }[] = [];
    let wake = () => {};
    const id = rpc.onAccountChange(this.address, ({ data, owner }) => {
      queue.push({ data, owner: owner.toString() });
      wake();
    });
    const onAbort = () => wake();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (!signal?.aborted) {
        const next = queue.shift();
        if (next) yield this.feed.decode(next.data, next.owner);
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await rpc.removeAccountChangeListener(id);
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
      instruction: new TransactionInstruction({
        programId: d.program,
        keys: [
          { pubkey: d.admin, isSigner: true, isWritable: false },
          { pubkey: d.address, isSigner: false, isWritable: true },
        ],
        data: d.feed.encode(this.sequence, this.value),
      }),
      config: d.feed.updateConfig(d.options.priorityFee),
    };
  }

  /** Exact v1 limits, signed by the admin, who pays, confirmed. */
  async send(admin: Signer): Promise<TransactionSignature> {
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
  async instructions(): Promise<DeployInstructions> {
    const d = this.doppler;
    const elf = d.feed.elf();
    const loader = LoaderV3Program.programId;
    const buffer = await PublicKey.createWithSeed(d.admin, BUFFER_SEED, loader);
    const [programdata] = await PublicKey.findProgramAddress([d.program.toBytes()], loader);
    const bufferLen = BUFFER_HEADER + elf.length;
    const feedLen = HEADER + d.feed.size;
    const rent = (space: number): Promise<bigint> | bigint =>
      this.lamportsPerByte !== undefined
        ? rentFor(space, this.lamportsPerByte)
        : d.options.rpc.getMinimumBalanceForRentExemption(space);
    const [bufferLamports, programLamports, feedLamports] = await Promise.all([
      rent(bufferLen),
      rent(PROGRAM_LEN),
      rent(feedLen),
    ]);
    const create = (newAccountPubkey: PublicKey, seed: string, lamports: bigint, space: number, programId: PublicKey) =>
      SystemProgram.createAccountWithSeed({ fromPubkey: d.admin, newAccountPubkey, basePubkey: d.admin, seed, lamports, space, programId });
    return {
      instructions: [
        create(buffer, BUFFER_SEED, bufferLamports, bufferLen, loader),
        LoaderV3Program.initializeBuffer({ sourceAccount: buffer, bufferAuthority: d.admin }),
        LoaderV3Program.write({ bufferAccount: buffer, bufferAuthority: d.admin, offset: 0, bytes: elf }),
        create(d.program, d.manifest.seed, programLamports, PROGRAM_LEN, loader),
        LoaderV3Program.deployWithMaxDataLen({
          payerAccount: d.admin,
          programDataAccount: programdata,
          programAccount: d.program,
          bufferAccount: buffer,
          authority: d.admin,
          maxDataLen: BigInt(elf.length),
        }),
        immutable(LoaderV3Program.setAuthority({ bufferOrProgramDataAccount: programdata, currentAuthority: d.admin })),
        create(d.address, FEED_SEED, feedLamports, feedLen, d.program),
      ],
      config: d.feed.deployConfig(d.options.priorityFee),
    };
  }

  /** Exact v1 limits, one transaction: writes the program, deploys it immutable, and creates the feed account. The admin signs and pays. */
  async send(admin: Signer): Promise<TransactionSignature> {
    const d = this.doppler;
    expectAdmin(admin, d.admin);
    const { instructions, config } = await this.instructions();
    return send(d.options.rpc, admin, instructions, config);
  }
}
