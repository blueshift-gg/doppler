// Doppler feeds: `HEADER` bytes of `sequence` (little-endian u64, strictly increasing), then a packed payload.

import { HEADER, elfLen, generate, updateCu } from './program.js';

export { HEADER, elfLen, generate, updateCu };

export const FEED_SEED = 'feed';
/** The buffer lives only inside the deploy transaction, so one seed serves every deploy. */
export const BUFFER_SEED = 'buf';
/** Loader-v3 programdata: tag, slot, optional authority. */
export const PROGRAMDATA_HEADER = 4 + 8 + 1 + 32;
/** Loader-v3 buffer: tag, optional authority. */
export const BUFFER_HEADER = 4 + 1 + 32;
/** Loader-v3 program: tag, programdata address. */
export const PROGRAM_LEN = 4 + 32;

/**
 * A deploy's units: three `create_account`s and the loader's `create_account` CPI at 150 each
 * (system builtin `DEFAULT_COMPUTE_UNITS`), plus four loader-v3 instructions at 2_370 each.
 * Pinned by the live tests.
 */
const DEPLOY_CU = 4 * 150 + 4 * 2_370;
/**
 * Builtin and sysvar data a deploy loads: the system program (21 bytes on mainnet, 14 on devnet,
 * where a limit only needs to cover the larger), the loader, and the rent and clock sysvars.
 */
const DEPLOY_LOADED_DATA = 21 + 37 + 17 + 40;
/** SIMD-0186 per-account base metadata size. */
const ACCOUNT_OVERHEAD = 64;
/** `ACCOUNT_STORAGE_OVERHEAD` (solana-rent). */
const ACCOUNT_STORAGE_OVERHEAD = 128n;
const MAX_U64 = (1n << 64n) - 1n;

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

/**
 * Exact v1 transaction config for a standalone transaction, directly assignable to `@solana/kit`
 * and `@solana/web3.js` `V1TransactionConfig`.
 *
 * `loadedAccountsDataSizeLimit` accounts for every loaded account at SIMD-0186's 64 bytes plus its
 * data, including the admin fee payer. `priorityFeeLamports` is omitted when zero to save 8 wire
 * bytes.
 */
export type TransactionConfig = {
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
  priorityFeeLamports?: bigint;
};

function txConfig(computeUnitLimit: number, loadedAccountsDataSizeLimit: number, fee: number | bigint = 0): TransactionConfig {
  const lamports = priorityFee(fee);
  return lamports > 0n
    ? { computeUnitLimit, loadedAccountsDataSizeLimit, priorityFeeLamports: lamports }
    : { computeUnitLimit, loadedAccountsDataSizeLimit };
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

function toU64(value: number | bigint, what: string): bigint {
  const n = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : -1n;
  if (n < 0n || n > MAX_U64) throw new RangeError(`${what}: expected a non-negative u64, and a number must be a safe integer`);
  return n;
}

/** Validate a non-negative u64 total v1 priority fee in lamports. */
export function priorityFee(fee: number | bigint = 0): bigint {
  return toU64(fee, 'priorityFee');
}

/** Validate a non-negative u64 `lamportsPerByte` rent rate (SIMD-0194 / SIMD-0437). */
export function rentRate(lamportsPerByte: number | bigint): bigint {
  return toU64(lamportsPerByte, 'lamportsPerByte');
}

/** Minimum rent-exempt balance for `space` bytes at `lamportsPerByte` (SIMD-0194 / SIMD-0437). */
export function rentFor(space: number, lamportsPerByte: bigint): bigint {
  return (ACCOUNT_STORAGE_OVERHEAD + BigInt(space)) * lamportsPerByte;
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

  /** One v1 update: admin (payer), program, programdata, and feed. */
  updateConfig(fee: number | bigint = 0): TransactionConfig {
    const programdata = PROGRAMDATA_HEADER + elfLen(this.size);
    return txConfig(updateCu(this.size), 4 * ACCOUNT_OVERHEAD + PROGRAM_LEN + programdata + HEADER + this.size, fee);
  }

  /** One v1 deploy: admin (payer), buffer, program, programdata, feed, system and loader programs, and two sysvars. */
  deployConfig(fee: number | bigint = 0): TransactionConfig {
    return txConfig(DEPLOY_CU, 9 * ACCOUNT_OVERHEAD + DEPLOY_LOADED_DATA, fee);
  }

  /** Update instruction data, which is also the feed account layout. */
  encode(sequence: number | bigint, value: Payload<F>): Uint8Array {
    const u64 = toU64(sequence, 'sequence');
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
