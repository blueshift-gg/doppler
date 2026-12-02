// Doppler feeds: `HEADER` bytes of `sequence` (little-endian u64, strictly increasing), then a packed payload.

import { HEADER, generate, updateCu } from './program.js';

export { HEADER, generate, updateCu };

export const FEED_SEED = 'feed';
/** The buffer lives only inside the deploy transaction, so one seed serves every deploy. */
export const BUFFER_SEED = 'buf';
/** Loader-v3 programdata: tag, slot, optional authority. */
export const PROGRAMDATA_HEADER = 4 + 8 + 1 + 32;
/** Loader-v3 buffer: tag, optional authority. */
export const BUFFER_HEADER = 4 + 1 + 32;
/** Loader-v3 program: tag, programdata address. */
export const PROGRAM_LEN = 4 + 32;

/** `DEFAULT_COMPUTE_UNITS` of the system program, for the top-level `create_account`s and the loader's `create_account` CPI. */
const BUILTIN_IX_CU = 150;
/**
 * A deploy's own units: three `create_account`s, the loader's `create_account` CPI, and four loader-v3
 * instructions at 2_370 each. Measured at 10_080 on surfpool 1.8.0 for 328, 392 and 336-byte programs;
 * pinned by the live tests.
 */
const DEPLOY_CU = 4 * BUILTIN_IX_CU + 4 * 2_370;
/**
 * Builtin and sysvar data a deploy loads: the system program, 21 bytes on mainnet and 14 on devnet,
 * where a limit only needs to cover the larger; the loader; the rent and clock sysvars.
 */
const DEPLOY_LOADED_DATA = 21 + 37 + 17 + 40;
/** SIMD-0186. */
const ACCOUNT_OVERHEAD = 64;
/**
 * SIMD-0385 v1 transaction-size limit. web3.js 3.2.1 does not export this protocol constant, so
 * keep it here for clients and tests that need the v1 cap rather than the legacy packet size.
 */
export const V1_TRANSACTION_SIZE_LIMIT = 4096;
/** `FeeStructure::default()`. */
const LAMPORTS_PER_SIGNATURE = 5_000n;
/** The header is a u64. */
const MAX_SEQUENCE = (1n << 64n) - 1n;

const TYPES = {
  u8: { size: 1, signed: false },
  u16: { size: 2, signed: false },
  u32: { size: 4, signed: false },
  u64: { size: 8, signed: false },
  i8: { size: 1, signed: true },
  i16: { size: 2, signed: true },
  i32: { size: 4, signed: true },
  i64: { size: 8, signed: true },
  bool: { size: 1, signed: false },
} as const;

export type Ty = keyof typeof TYPES;
export type Field = { readonly name: string; readonly type: Ty; readonly len?: number };
/** What `DopplerClient.load` accepts before validation: a `doppler.json` import types `type` as `string`. */
export type FieldLike = { readonly name: string; readonly type: string; readonly len?: number };
/**
 * `doppler.json`: a feed is its admin and its seed. The program is `createWithSeed(admin, seed, loader)`,
 * the feed account `createWithSeed(admin, 'feed', program)`.
 */
export type Manifest<F extends readonly FieldLike[] = readonly Field[]> = {
  readonly admin: string;
  readonly seed: string;
  readonly fields: F;
};

type Scalar<T> = T extends 'u64' | 'i64' ? bigint : T extends 'bool' ? boolean : T extends Ty ? number : number | bigint | boolean;
type Value<K extends FieldLike> = K extends { readonly len: infer L extends number }
  ? number extends L
    ? Scalar<K['type']> | Scalar<K['type']>[]
    : L extends 1
      ? Scalar<K['type']>
      : Scalar<K['type']>[]
  : Scalar<K['type']>;
/** The value a manifest describes, one property per field, arrays for `len > 1`, bigints for 64 bits. */
export type Payload<F extends readonly FieldLike[]> = { [K in F[number] as K['name']]: Value<K> };

/** `sequence` is whatever the publisher writes; the clients write unix milliseconds. */
export type Reading<T> = { sequence: bigint; value: T };

/** The message-level config a v1 transaction carries instead of compute-budget instructions. */
export type TransactionConfig = {
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
  priorityFeeLamports: bigint;
};

/**
 * The resources and fee for one Doppler transaction. `computeUnits` and `loadedBytes` are exactly what
 * the v1 message config sets for a transaction holding only the Doppler instructions and using the admin
 * as fee payer; `loadedBytes` includes the auto-loaded programdata account on an update, and on a deploy
 * includes the payer while conservatively counting created accounts. `priorityFee` is
 * `ceil(unitPrice * computeUnits / 1e6)` lamports, and `lamports` is the total fee: 5,000 per signature
 * plus `priorityFee`.
 */
export type Budget = {
  computeUnits: number;
  loadedBytes: number;
  priorityFee: bigint;
  lamports: bigint;
};

/** The message config for a budget, shared by both clients and usable in a transaction of your own. */
export function transactionConfig(budget: Budget): TransactionConfig {
  return {
    computeUnitLimit: budget.computeUnits,
    loadedAccountsDataSizeLimit: budget.loadedBytes,
    priorityFeeLamports: budget.priorityFee,
  };
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

function key(text: unknown, what: string): Uint8Array {
  if (typeof text !== 'string') throw new TypeError(`${what}: a key is 32 bytes in base58`);
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros++;

  let n = 0n;
  for (const c of text.slice(zeros)) {
    const digit = ALPHABET.indexOf(c);
    if (digit < 0) throw new TypeError(`${what}: a key is 32 bytes in base58`);
    n = n * 58n + BigInt(digit);
  }
  const bytes = new Uint8Array(32);
  let valueBytes = 0;
  for (let i = 31; n > 0n; i--, n >>= 8n) {
    bytes[i] = Number(n & 0xffn);
    valueBytes++;
  }
  if (zeros + valueBytes !== 32) throw new TypeError(`${what}: a key is 32 bytes in base58`);
  return bytes;
}

function base58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;

  let n = 0n;
  for (let i = zeros; i < bytes.length; i++) n = (n << 8n) | BigInt(bytes[i]!);

  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

type Slot = { name: string; type: Ty; len: number; offset: number };

/** `unitPrice` is micro-lamports per compute unit; the fee is `5000` per signature plus `ceil(unitPrice * units / 1e6)`. */
function budget(computeUnits: number, loadedBytes: number, unitPrice: number | bigint): Budget {
  const priorityFee = (BigInt(unitPrice) * BigInt(computeUnits) + 999_999n) / 1_000_000n;
  return {
    computeUnits,
    loadedBytes,
    priorityFee,
    lamports: LAMPORTS_PER_SIGNATURE + priorityFee,
  };
}

function layout(fields: unknown): { slots: Slot[]; size: number } {
  if (!Array.isArray(fields) || fields.length === 0) throw new TypeError('a payload needs at least one field');
  const slots: Slot[] = [];
  let size = 0;
  for (const field of fields as FieldLike[]) {
    const { name, type, len = 1 } = field;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('a field name must be an identifier');
    if (slots.some((s) => s.name === name)) throw new TypeError(`${name}: a field name must be unique`);
    if (!Object.hasOwn(TYPES, type)) throw new TypeError(`${name}: a field type is one of ${Object.keys(TYPES).join(', ')}`);
    if (!Number.isInteger(len) || len < 1 || len > 0xffff) throw new TypeError(`${name}: a field length is 1 to 65535`);
    slots.push({ name, type: type as Ty, len, offset: size });
    size += TYPES[type as Ty].size * len;
  }
  return { slots, size };
}

function get(view: DataView, at: number, type: Ty): number | bigint | boolean {
  switch (type) {
    case 'u8': return view.getUint8(at);
    case 'u16': return view.getUint16(at, true);
    case 'u32': return view.getUint32(at, true);
    case 'u64': return view.getBigUint64(at, true);
    case 'i8': return view.getInt8(at);
    case 'i16': return view.getInt16(at, true);
    case 'i32': return view.getInt32(at, true);
    case 'i64': return view.getBigInt64(at, true);
    case 'bool': return view.getUint8(at) !== 0;
  }
}

function put(view: DataView, at: number, { name, type }: Slot, x: unknown): void {
  if (type === 'bool') {
    if (typeof x !== 'boolean') throw new TypeError(`${name}: expected a boolean`);
    view.setUint8(at, x ? 1 : 0);
    return;
  }
  if (typeof x !== 'bigint' && !(typeof x === 'number' && Number.isInteger(x))) throw new TypeError(`${name}: expected an integer for ${type}`);
  const { size, signed } = TYPES[type];
  const bits = BigInt(8 * size);
  const n = BigInt(x);
  const min = signed ? -(1n << (bits - 1n)) : 0n;
  const max = (1n << (signed ? bits - 1n : bits)) - 1n;
  if (n < min || n > max) throw new RangeError(`${name}: ${x} does not fit ${type}`);
  if (size === 8) view.setBigUint64(at, BigInt.asUintN(64, n), true);
  else if (size === 4) view.setUint32(at, Number(BigInt.asUintN(32, n)), true);
  else if (size === 2) view.setUint16(at, Number(BigInt.asUintN(16, n)), true);
  else view.setUint8(at, Number(BigInt.asUintN(8, n)));
}

/** One program, one admin, one payload layout, one feed account. */
export class Feed<F extends readonly FieldLike[] = readonly Field[]> {
  private constructor(
    readonly manifest: Manifest<F>,
    /** `createWithSeed(admin, seed, loader)`. */
    readonly program: string,
    /** The feed account: `createWithSeed(admin, FEED_SEED, program)`. */
    readonly address: string,
    /** Payload bytes. */
    readonly size: number,
    private readonly slots: Slot[],
    private readonly adminKey: Uint8Array,
  ) {}

  /** Validates the manifest and derives the program and the feed address. */
  static async load<const F extends readonly FieldLike[]>(manifest: Manifest<F>): Promise<Feed<F>> {
    const admin = key(manifest.admin, 'admin');
    const seed = new TextEncoder().encode(typeof manifest.seed === 'string' ? manifest.seed : '');
    if (seed.length < 1 || seed.length > 32) throw new TypeError('seed: a seed is 1 to 32 bytes');
    const { slots, size } = layout(manifest.fields);
    const withSeed = async (base: Uint8Array, seed: Uint8Array, owner: Uint8Array) =>
      new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...base, ...seed, ...owner])));
    const program = await withSeed(admin, seed, key(LOADER, 'loader'));
    const address = await withSeed(admin, new TextEncoder().encode(FEED_SEED), program);
    return new Feed(manifest, base58(program), base58(address), size, slots, admin);
  }

  get admin(): string {
    return this.manifest.admin;
  }

  elf(): Uint8Array {
    return generate(this.adminKey, this.size);
  }

  /** One update: the program, its programdata and the feed; the admin signs. */
  updateBudget(unitPrice: number | bigint): Budget {
    const programdata = PROGRAMDATA_HEADER + this.elf().length;
    return budget(updateCu(this.size), 4 * ACCOUNT_OVERHEAD + PROGRAM_LEN + programdata + HEADER + this.size, unitPrice);
  }

  /** One deploy: buffer, program, programdata, feed, the system and loader programs, two sysvars; the admin signs. */
  deployBudget(unitPrice: number | bigint): Budget {
    return budget(DEPLOY_CU, 9 * ACCOUNT_OVERHEAD + DEPLOY_LOADED_DATA, unitPrice);
  }

  /** Update instruction data, which is also the feed account layout. */
  encode(sequence: number | bigint, value: Payload<F>): Uint8Array {
    const u64 = typeof sequence === 'bigint' ? sequence : Number.isSafeInteger(sequence) ? BigInt(sequence) : -1n;
    if (u64 < 0n || u64 > MAX_SEQUENCE) throw new RangeError('sequence: expected a non-negative u64, and a number must be a safe integer');
    const data = new Uint8Array(HEADER + this.size);
    const view = new DataView(data.buffer);
    view.setBigUint64(0, u64, true);
    const fields = value as Record<string, unknown>;
    for (const slot of this.slots) {
      const x = fields[slot.name];
      const at = HEADER + slot.offset;
      if (slot.len === 1) {
        put(view, at, slot, x);
      } else {
        if (!Array.isArray(x) || x.length !== slot.len) throw new TypeError(`${slot.name}: expected ${slot.len} × ${slot.type}`);
        x.forEach((e, i) => put(view, at + i * TYPES[slot.type].size, slot, e));
      }
    }
    return data;
  }

  /** Feed account data; `owner` must be the program. */
  decode(data: ArrayBufferView, owner: string): Reading<Payload<F>> {
    if (owner !== this.program) throw new Error('the account is not owned by the feed program');
    if (data.byteLength !== HEADER + this.size) throw new Error('the account size does not match the payload');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const value: Record<string, unknown> = {};
    for (const { name, type, len, offset } of this.slots) {
      const at = HEADER + offset;
      value[name] = len === 1 ? get(view, at, type) : Array.from({ length: len }, (_, i) => get(view, at + i * TYPES[type].size, type));
    }
    return { sequence: view.getBigUint64(0, true), value: value as Payload<F> };
  }
}
