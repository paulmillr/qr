/*!
 * Copyright (c) 2023 Paul Miller (paulmillr.com)
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
/**
 * QR code generator (encoder). Self-contained (no imports); the decoder and
 * its shared machinery (Bitmap, tables, GF/RS) live in `decode.ts`.
 *
 * What was deliberately dropped vs the full encoder: the tri-state Bitmap
 * drawing DSL, the shared decoder utilities, and verbose validation messages.
 * What was deliberately kept: word-parallel mask penalty scoring over packed
 * bit rows — it is the one optimization whose absence would make
 * large-payload encodes ~5-10x slower while costing only a few hundred
 * bytes — plus a single-slot per-version cache of the symbol template,
 * zigzag order and mask planes (see SymCache).
 * @module
 */

/** Error correction mode. low: 7%, medium: 15%, quartile: 25%, high: 30%. */
export type ErrorCorrection = 'low' | 'medium' | 'quartile' | 'high';
/** QR payload encoding name. */
export type EncodingType = 'numeric' | 'alphanumeric' | 'byte';
/** Supported encoder outputs. */
export type Output = 'raw' | 'ascii' | 'term' | 'gif' | 'svg' | 'data-url';
const MAX_OUTPUT_SIZE = 1024;
const MAX_COMPACT_OUTPUT_SIZE = MAX_OUTPUT_SIZE * 4;
/** QR version: 1..40, determines symbol size. */
export type Version = number;
/** QR mask pattern index. */
export type Mask = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
/** Width and height pair. */
export type Size = {
  /** Pixel height. */
  height: number;
  /** Pixel width. */
  width: number;
};
/**
 * Bytes API type helpers for old + new TypeScript.
 *
 * TS 5.6 has `Uint8Array`, while TS 5.9+ made it generic `Uint8Array<ArrayBuffer>`.
 * We can't use specific return type, because TS 5.6 will error.
 * We can't use generic return type, because most TS 5.9 software will expect specific type.
 *
 * Maps typed-array input leaves to broad forms.
 * These are compatibility adapters, not ownership guarantees.
 *
 * - `TArg` keeps byte inputs broad.
 * - `TRet` marks byte outputs for TS 5.6 and TS 5.9+ compatibility.
 */
export type TypedArg<T> = T extends BigInt64Array
  ? BigInt64Array
  : T extends BigUint64Array
    ? BigUint64Array
    : T extends Float32Array
      ? Float32Array
      : T extends Float64Array
        ? Float64Array
        : T extends Int16Array
          ? Int16Array
          : T extends Int32Array
            ? Int32Array
            : T extends Int8Array
              ? Int8Array
              : T extends Uint16Array
                ? Uint16Array
                : T extends Uint32Array
                  ? Uint32Array
                  : T extends Uint8ClampedArray
                    ? Uint8ClampedArray
                    : T extends Uint8Array
                      ? Uint8Array
                      : never;
/** Maps typed-array output leaves to narrow TS-compatible forms. */
export type TypedRet<T> = T extends BigInt64Array
  ? ReturnType<typeof BigInt64Array.of>
  : T extends BigUint64Array
    ? ReturnType<typeof BigUint64Array.of>
    : T extends Float32Array
      ? ReturnType<typeof Float32Array.of>
      : T extends Float64Array
        ? ReturnType<typeof Float64Array.of>
        : T extends Int16Array
          ? ReturnType<typeof Int16Array.of>
          : T extends Int32Array
            ? ReturnType<typeof Int32Array.of>
            : T extends Int8Array
              ? ReturnType<typeof Int8Array.of>
              : T extends Uint16Array
                ? ReturnType<typeof Uint16Array.of>
                : T extends Uint32Array
                  ? ReturnType<typeof Uint32Array.of>
                  : T extends Uint8ClampedArray
                    ? ReturnType<typeof Uint8ClampedArray.of>
                    : T extends Uint8Array
                      ? ReturnType<typeof Uint8Array.of>
                      : never;
/** Recursively adapts byte-carrying API input types. See {@link TypedArg}. */
export type TArg<T> =
  | T
  | ([TypedArg<T>] extends [never]
      ? T extends (...args: infer A) => infer R
        ? ((...args: { [K in keyof A]: TRet<A[K]> }) => TArg<R>) & {
            [K in keyof T]: T[K] extends (...args: any) => any ? T[K] : TArg<T[K]>;
          }
        : T extends [infer A, ...infer R]
          ? [TArg<A>, ...{ [K in keyof R]: TArg<R[K]> }]
          : T extends readonly [infer A, ...infer R]
            ? readonly [TArg<A>, ...{ [K in keyof R]: TArg<R[K]> }]
            : T extends (infer A)[]
              ? TArg<A>[]
              : T extends readonly (infer A)[]
                ? readonly TArg<A>[]
                : T extends Promise<infer A>
                  ? Promise<TArg<A>>
                  : T extends object
                    ? { [K in keyof T]: TArg<T[K]> }
                    : T
      : TypedArg<T>);
/** Recursively adapts byte-carrying API output types. See {@link TypedArg}. */
export type TRet<T> = T extends unknown
  ? T &
      ([TypedRet<T>] extends [never]
        ? T extends (...args: infer A) => infer R
          ? ((...args: { [K in keyof A]: TArg<A[K]> }) => TRet<R>) & {
              [K in keyof T]: T[K] extends (...args: any) => any ? T[K] : TRet<T[K]>;
            }
          : T extends [infer A, ...infer R]
            ? [TRet<A>, ...{ [K in keyof R]: TRet<R[K]> }]
            : T extends readonly [infer A, ...infer R]
              ? readonly [TRet<A>, ...{ [K in keyof R]: TRet<R[K]> }]
              : T extends (infer A)[]
                ? TRet<A>[]
                : T extends readonly (infer A)[]
                  ? readonly TRet<A>[]
                  : T extends Promise<infer A>
                    ? Promise<TRet<A>>
                    : T extends object
                      ? { [K in keyof T]: TRet<T[K]> }
                      : T
        : TypedRet<T>)
  : never;

/** SVG-specific QR output options. */
export type SvgQrOpts = { optimize?: boolean | undefined };
/** QR Code generation options. */
export type QrOpts = {
  ecc?: ErrorCorrection | undefined;
  encoding?: EncodingType | 'mixed' | undefined;
  textEncoder?: (text: string) => Uint8Array;
  version?: number | undefined;
  mask?: number | undefined;
  border?: number | undefined;
  scale?: number | undefined;
  optimize?: boolean | undefined;
};

/**
 * ISO/IEC 18004:2024 Table 1: total codewords by version (shared with the
 * decoder). Computed as data modules / 8: symbol area minus function
 * patterns (finders+separators+format 191+timing, alignment grid overlaps
 * removed) minus version info for ver >= 7.
 */
const BYTES: number[] = /* @__PURE__ */ (() => {
  const res: number[] = [];
  for (let ver = 1; ver <= 40; ver++) {
    let bits = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      const align = Math.floor(ver / 7) + 2;
      bits -= (25 * align - 10) * align - 55;
      if (ver >= 7) bits -= 36;
    }
    res.push(bits >>> 3);
  }
  return res;
})();
/** All error-correction levels, in spec table order (also the packed-table segment order). */
const ECC_LEVELS: ErrorCorrection[] = ['low', 'medium', 'quartile', 'high'];
/** ISO/IEC 18004:2024 Table 9: ECC codewords per block, by level (shared with the decoder). */
// prettier-ignore
const WORDS_PER_BLOCK: Record<ErrorCorrection, number[]> = {
  low: [
    7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
    28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  medium: [
    10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
    26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
  quartile: [
    13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30,
    28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  high: [
    17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28,
    30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
};
/** ISO/IEC 18004:2024 Table 9: error-correction block count by version and level. */
// prettier-ignore
const ECC_BLOCKS: Record<ErrorCorrection, number[]> = {
  low:      [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  medium:   [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  quartile: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  high:     [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};

/** ISO/IEC 18004:2024 §7.9.1 Table 12: error-correction-level format indicators. */
const EC_CODE: Record<ErrorCorrection, number> = { low: 1, medium: 0, quartile: 3, high: 2 };

/** ISO/IEC 18004:2024 Table 5: alphanumeric characters in value order. */
const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/**
 * Alignment pattern center coordinates for a version (ISO/IEC 18004:2024
 * Annex E). Exported for custom-design renderers (qrbtf-style module
 * classification): every alignment pattern is centered on (cx, cy) for each
 * pair from this list, except where it would overlap a finder pattern.
 * Coordinates are borderless-symbol module indices.
 */
function alignmentPatterns(ver: number): number[] {
  ver = asVersion(ver);
  if (ver === 1) return [];
  const last = 21 + 4 * (ver - 1) - 7;
  const count = Math.ceil((last - 6) / 28);
  let interval = Math.floor((last - 6) / count);
  if (interval % 2) interval += 1;
  else if (((last - 6) % count) * 2 >= count) interval += 2;
  const res = [6];
  for (let m = 1; m < count; m++) res.push(last - (count - m) * interval);
  res.push(last);
  return res;
}

/** BCH-protected masked format word from ISO/IEC 18004:2024 §7.9.1 and Annex C.2. */
function formatBits(ecc: ErrorCorrection, mask: number): number {
  const data = (EC_CODE[ecc] << 3) | mask;
  let d = data;
  for (let i = 0; i < 10; i++) d = (d << 1) ^ ((d >> 9) * 0b10100110111);
  return ((data << 10) | d) ^ 0b101010000010010;
}
/** Golay-protected 18-bit version word (ISO/IEC 18004:2024 §7.10 / Annex D.2). */
function versionBits(ver: number): number {
  let d = ver;
  for (let i = 0; i < 12; i++) d = (d << 1) ^ ((d >> 11) * 0b1111100100101);
  return (ver << 12) | d;
}

// Per-mode spec parameters: [lenBits v1-9, v10-26, v27-40, mode indicator, 1/6-bit char rate].
const MODES: Record<EncodingType, number[]> = {
  numeric: [10, 12, 14, 1, 20],
  alphanumeric: [9, 11, 13, 2, 33],
  byte: [8, 16, 16, 4, 48],
};

/**
 * GF(2^8) exp/log tables with the QR primitive polynomial 0x11d. EXP is
 * doubled so products of two logs index it without a mod. Shared with the
 * decoder (it corrects with the same field the encoder generates parity in);
 * the PURE-annotated initializer lets bundlers drop it for consumers that
 * only import the spec tables above.
 */
const GF256: { exp: Uint8Array; log: Uint8Array } = /* @__PURE__ */ (() => {
  const exp = new Uint8Array(510);
  const log = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    exp[i] = exp[i + 255] = x;
    log[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  return { exp, log };
})();

// Reed-Solomon generator polynomial (leading 1 dropped); one per symbol.
function rsGenerator(eccWords: number): Uint8Array {
  const { exp: EXP, log: LOG } = GF256;
  const gen = new Uint8Array(eccWords); // coefficients after the leading x^n
  gen[eccWords - 1] = 1;
  for (let i = 0, root = 1; i < eccWords; i++) {
    for (let j = 0; j < eccWords; j++) {
      const c = gen[j];
      gen[j] = (c ? EXP[LOG[c] + LOG[root]] : 0) ^ (j + 1 < eccWords ? gen[j + 1] : 0);
    }
    root = EXP[LOG[root] + 1]; // next power of alpha
  }
  return gen;
}

type RsCache = { gen: Uint8Array; mul32: Int32Array };
const RS_CACHE: (RsCache | undefined)[] = [];

// Generator and all coefficient*feedback products, shared by every symbol
// with the same parity length; entries are generated lazily. `mul32` holds
// products four to a word (coefficient j in byte j & 3 of word
// j >> 2) for the word-wise remainder loop.
function rsCached(eccWords: number): RsCache {
  let cached = RS_CACHE[eccWords];
  if (cached !== undefined) return cached;
  const gen = rsGenerator(eccWords);
  const { exp: EXP, log: LOG } = GF256;
  const stride = (eccWords + 3) >>> 2;
  const mul32 = new Int32Array(256 * stride);
  for (let f = 1; f < 256; f++) {
    const lf = LOG[f];
    for (let j = 0; j < eccWords; j++) {
      const c = gen[j];
      if (c) mul32[f * stride + (j >>> 2)] |= EXP[LOG[c] + lf] << (8 * (j & 3));
    }
  }
  return (RS_CACHE[eccWords] = { gen, mul32 });
}

const RS_TMP = /* @__PURE__ */ new Int32Array(8);
const DATA_TMP = /* @__PURE__ */ new Uint8Array(2956);

// Reed-Solomon LFSR remainder into RS_TMP, four coefficients per word: each
// data byte shifts the remainder down one byte across the words and XORs
// in the packed products row of the feedback byte.
function rsRem(
  data: Uint8Array,
  start: number,
  len: number,
  stride: number,
  mul32: TArg<Int32Array>
): void {
  const last = stride - 1;
  const w = RS_TMP.fill(0, 0, stride);
  for (let i = start, end = start + len; i < end; i++) {
    let cur = w[0];
    const off = (data[i] ^ (cur & 0xff)) * stride;
    for (let k = 0; k < last; k++) {
      const next = w[k + 1];
      w[k] = ((cur >>> 8) | (next << 24)) ^ mul32[off + k];
      cur = next;
    }
    w[last] = (cur >>> 8) ^ mul32[off + last];
  }
}

// Reed-Solomon parity via LFSR remainder, four coefficients a word.
function rsEcc(data: Uint8Array, gen: Uint8Array, mul32: TArg<Int32Array>): Uint8Array {
  const eccWords = gen.length;
  rsRem(data, 0, data.length, mul32.length >>> 8, mul32);
  const res = new Uint8Array(eccWords);
  for (let j = 0; j < eccWords; j++) res[j] = RS_TMP[j >>> 2] >>> (8 * (j & 3));
  return res;
}

const dataBits = (ver: number, ecc: ErrorCorrection): number =>
  (BYTES[ver - 1] - WORDS_PER_BLOCK[ecc][ver - 1] * ECC_BLOCKS[ecc][ver - 1]) << 3;

const err = (msg: string): never => {
  throw new Error(msg);
};

function asVersion(ver: unknown): number {
  if (typeof ver !== 'number') throw new TypeError(`"ver" expected number, got type=${typeof ver}`);
  if (!Number.isSafeInteger(ver)) throw new RangeError(`"ver" expected safe integer, got ${ver}`);
  if (ver < 1 || ver > 40) throw new RangeError(`Invalid version=${ver}. Expected number [1..40]`);
  return ver;
}

function detectType(str: string): EncodingType {
  let type: EncodingType = 'numeric';
  for (let i = 0; i < str.length; i++) {
    const v = ALNUM_VAL[str.charCodeAt(i)]; // undefined past 127 -> byte
    if (!(v >= 0)) return 'byte';
    if (v > 9) type = 'alphanumeric';
  }
  return type;
}

// charCode -> alphanumeric value; -1 outside the Table 5 alphabet. Replaces
// a 45-char indexOf scan per character in the encode hot path.
const ALNUM_VAL: Int8Array = /* @__PURE__ */ (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < ALPHANUMERIC.length; i++) t[ALPHANUMERIC.charCodeAt(i)] = i;
  return t;
})();

// One run in a single mode. Mixed byte runs are encoded one at a time so they can share UTF8_TMP.
type Segment = { type: EncodingType; text: string; utf8?: Uint8Array | undefined };
// Persistent linked list of mode-switch boundaries for one active DP path.
type Switch = [pos: number, mode: number, prev: Switch | undefined];

// Fewest-bits split of text into numeric / alphanumeric / byte segments for
// one version class (header sizes differ per class). Shortest path over
// (character, mode) states as in Nayuki's "Optimal text segmentation for QR
// Codes": costs are in 1/6 bits so the 10/3 and 11/2 bit rates stay
// integral, and a segment is rounded up to whole bits where it ends.
function segmentText(text: string, verClass: number): Segment[] {
  let end = text.length;
  const modes = Object.keys(MODES) as EncodingType[];
  const head = modes.map((t) => (4 + MODES[t][verClass]) * 6);
  const cost = [...head];
  const prev: (Switch | undefined)[] = [];
  let mode = 0;
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    const v = ALNUM_VAL[c]; // undefined past 127
    // UTF-8 bytes per UTF-16 unit: a surrogate pair is 2 + 2. A lone
    // surrogate (3 bytes) is undercounted, which can only cost optimality:
    // capacity is checked against the encoded bytes.
    cost[0] += v >= 0 && v < 10 ? 20 : Infinity;
    cost[1] += v >= 0 ? 33 : Infinity;
    cost[2] += c < 0x80 ? 48 : c < 0x800 || c >> 11 === 27 ? 96 : 144;
    // Best cost after closing a segment at char i (same predecessor for any mode switch).
    let bestCost = Infinity;
    for (let m = 0; m < 3; m++) {
      const w = Math.ceil(cost[m] / 6) * 6;
      if (w < bestCost) {
        bestCost = w;
        mode = m;
      }
    }
    // Either keep mode m open, or close `mode` at i + 1 and open m.
    // For m === mode, bestCost + head[m] > cost[m], so prev[mode] is never overwritten.
    for (let m = 0; m < 3; m++) {
      const sw = bestCost + head[m];
      if (sw < cost[m]) {
        cost[m] = sw;
        prev[m] = [i + 1, mode, prev[mode]];
      }
    }
  }
  const res: Segment[] = [];
  for (let p = prev[mode]; ; end = p[0], mode = p[1], p = p[2]) {
    res.unshift({ type: modes[mode], text: text.slice(p ? p[0] : 0, end) });
    if (!p) return res;
  }
}

// Single-segment payload: the default encoding.
function encodeData(
  ver: number,
  ecc: ErrorCorrection,
  text: string,
  type: EncodingType,
  utf8: Uint8Array | undefined
): Uint8Array {
  return encodeSegments(ver, ecc, [{ type, text, utf8 }]);
}

// Segment bits + terminator + padding + RS interleaving.
function encodeSegments(ver: number, ecc: ErrorCorrection, segments: Segment[]): Uint8Array {
  const totalBytes = BYTES[ver - 1];
  const words = WORDS_PER_BLOCK[ecc][ver - 1];
  const numBlocks = ECC_BLOCKS[ecc][ver - 1];
  const dataBytes = totalBytes - words * numBlocks;
  const capBits = dataBytes << 3;
  const res = new Uint8Array(totalBytes);
  // Single-block symbols need no interleaving: pack directly into `res`.
  const bytes = numBlocks === 1 ? res : DATA_TMP;
  let acc = 0;
  let accBits = 0;
  let bytePos = 0;
  const push = (value: number, len: number) => {
    acc = (acc << len) | value;
    for (accBits += len; accBits >= 8;) bytes[bytePos++] = (acc >>> (accBits -= 8)) & 0xff;
  };
  const cls = ((ver + 7) / 17) | 0;
  for (const { type, text, utf8 } of segments) {
    const info = MODES[type];
    const lengthBits = info[cls];
    const src = type === 'byte' ? (utf8 ?? encodeUtf8(text, dataBytes)) : undefined;
    const dataLen = src === undefined || src === UTF8_TMP ? text.length : src.length;
    if (dataLen >= 1 << lengthBits) err('Capacity overflow');
    push(info[3], 4);
    push(dataLen, lengthBits);
    if (type === 'numeric') {
      let i = 0;
      for (; i + 2 < dataLen; i += 3)
        push(
          (text.charCodeAt(i) - 48) * 100 +
            (text.charCodeAt(i + 1) - 48) * 10 +
            (text.charCodeAt(i + 2) - 48),
          10
        );
      if (i < dataLen) {
        const rem = dataLen - i;
        push(
          rem === 1
            ? text.charCodeAt(i) - 48
            : (text.charCodeAt(i) - 48) * 10 + (text.charCodeAt(i + 1) - 48),
          rem * 3 + 1
        );
      }
    } else if (type === 'alphanumeric') {
      for (let i = 0; i + 1 < dataLen; i += 2)
        push(ALNUM_VAL[text.charCodeAt(i)] * 45 + ALNUM_VAL[text.charCodeAt(i + 1)], 11);
      if (dataLen & 1) push(ALNUM_VAL[text.charCodeAt(dataLen - 1)], 6);
    } else {
      // A byte segment can start at any bit offset after a numeric or alphanumeric run.
      const shift = 8 - accBits;
      for (let i = 0; i < dataLen; i++) {
        const b = src![i];
        bytes[bytePos++] = (acc << shift) | (b >>> accBits);
        acc = b;
      }
    }
  }
  const bitPos = bytePos * 8 + accBits;
  if (bitPos > capBits) err('Capacity overflow');
  if (accBits) bytes[bytePos++] = (acc << (8 - accBits)) & 0xff;
  // Terminator + alignment zeros, then alternating pad codewords.
  const padStart = (Math.min(capBits, bitPos + 4) + 7) >>> 3;
  while (bytePos < padStart) bytes[bytePos++] = 0;
  for (let i = padStart, pad = 0; i < dataBytes; i++, pad ^= 1) bytes[i] = pad ? 0x11 : 0xec;
  // Compute RS parity and interleave blocks directly into `res`.
  const { mul32 } = rsCached(words);
  const stride = mul32.length >>> 8;
  const blockLen = Math.floor(totalBytes / numBlocks) - words;
  const shortBlocks = numBlocks - (totalBytes % numBlocks);
  const longStart = blockLen * numBlocks;
  for (let b = 0, pos = 0; b < numBlocks; b++) {
    const isLong = b >= shortBlocks;
    const len = blockLen + (isLong ? 1 : 0);
    if (numBlocks > 1) {
      for (let j = 0; j < blockLen; j++) res[j * numBlocks + b] = bytes[pos + j];
      if (isLong) res[longStart + (b - shortBlocks)] = bytes[pos + blockLen];
    }
    rsRem(bytes, pos, len, stride, mul32);
    for (let j = 0; j < words; j++)
      res[dataBytes + j * numBlocks + b] = RS_TMP[j >>> 2] >>> (8 * (j & 3));
    pos += len;
  }
  return res;
}

/**
 * ISO/IEC 18004:2024 Table 10 mask predicates, evaluated arithmetically as an
 * 8-bit vector (bit m set when mask predicate m fires at x,y). Shared with
 * the decoder, which tests a single mask's bit to unmask read modules.
 */
function maskCalc(x: number, y: number): number {
  const x2 = x % 2;
  const y2 = y % 2;
  const x3 = x % 3;
  const xy3 = (x3 * (y % 3)) % 3;
  const xy2 = x2 & y2;
  let bits = 0;
  if (x2 === y2) bits |= 1;
  if (y2 === 0) bits |= 2;
  if (x3 === 0) bits |= 4;
  if ((x + y) % 3 === 0) bits |= 8;
  if ((Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0) bits |= 16;
  if (xy2 + xy3 === 0) bits |= 32;
  if ((xy2 + xy3) % 2 === 0) bits |= 64;
  if (((x2 ^ y2) + xy3) % 2 === 0) bits |= 128;
  return bits;
}
// Every predicate is periodic in 6 columns and 12 rows, so the vector is a
// 72-entry lookup filled once from the arithmetic.
const MASK_TABLE: Uint8Array = /* @__PURE__ */ (() => {
  const t = new Uint8Array(72);
  for (let y = 0; y < 12; y++) for (let x = 0; x < 6; x++) t[y * 6 + x] = maskCalc(x, y);
  return t;
})();
function maskBits(x: number, y: number): number {
  return MASK_TABLE[(y % 12) * 6 + (x % 6)];
}

const POP16: Uint8Array = /* @__PURE__ */ (() => {
  const t = new Uint8Array(1 << 16);
  for (let i = 1; i < t.length; i++) t[i] = t[i >>> 1] + (i & 1);
  return t;
})();
const popcnt = (n: number): number => POP16[n & 0xffff] + POP16[n >>> 16];

const TRANSPOSE_TMP = /* @__PURE__ */ new Int32Array(32);
const T32_MASKS = [0x55555555, 0x33333333, 0x0f0f0f0f, 0x00ff00ff, 0x0000ffff];
// 32x32 in-place bit-matrix transpose (butterfly network).
function transpose32(a: Int32Array): void {
  for (let stage = 0; stage < 5; stage++) {
    const m = T32_MASKS[stage];
    const s = 1 << stage;
    for (let i = 0; i < 32; i += s << 1) {
      for (let k = 0; k < s; k++) {
        const x = a[i + k];
        const y = a[i + k + s];
        const t = ((x >>> s) ^ y) & m;
        a[i + k] = x ^ (t << s);
        a[i + k + s] = y ^ t;
      }
    }
  }
}

// Packed square bit matrix: LSB-first bits, `words` i32 per row. Bits at
// x >= size are kept zero — the penalty scanners rely on that invariant.
// Signed words on purpose: every consumer is bitwise or popcount, and a
// v1 symbol never sets bit 31, so an engine that meets v1 first specializes
// on int32; the first full word from a Uint32Array then arrives as a double
// and the recompiled mixed-type code stays slower for the whole process.
type Mat = { size: number; words: number; v: Int32Array };
const mat = (size: number): Mat => {
  const words = (size + 31) >>> 5;
  return { size, words, v: new Int32Array(words * size) };
};
const matGet = (m: Mat, x: number, y: number): number =>
  (m.v[y * m.words + (x >>> 5)] >>> (x & 31)) & 1;
const matSet = (m: Mat, x: number, y: number, bit: number): void => {
  const i = y * m.words + (x >>> 5);
  const b = 1 << (x & 31);
  m.v[i] = bit ? m.v[i] | b : m.v[i] & ~b;
};

function transposeMat(src: Mat, dst: Mat): void {
  const { size, words, v } = src;
  const tmp = TRANSPOSE_TMP;
  for (let by = 0; by < size; by += 32) {
    for (let bx = 0; bx < words; bx++) {
      const rows = Math.min(32, size - by);
      for (let r = 0; r < rows; r++) tmp[r] = v[(by + r) * words + bx];
      tmp.fill(0, rows);
      transpose32(tmp);
      for (let i = 0, dstY = bx * 32; i < 32 && dstY < size; i++, dstY++) {
        dst.v[dstY * dst.words + (by >>> 5)] = tmp[i];
      }
    }
  }
}

// N1: runs >= 5 score 3 + (L-5), over all columns at once (32 per stripe).
// D_y = row^row+1 flags changes; a monochrome 5-window is 4 clear D bits, and
// each run contributes (L-4) windows plus one run-start window counted twice.
function runsPenaltyVertical(m: Mat): number {
  const { size, words, v } = m;
  const tail = size & 31 ? ~(-1 << (size & 31)) : -1;
  let score = 0;
  for (let wi = 0; wi < words; wi++) {
    const valid = wi === words - 1 ? tail : -1;
    let r3 = v[3 * words + wi];
    let dPrev = -1;
    let d0 = v[wi] ^ v[words + wi];
    let d1 = v[words + wi] ^ v[2 * words + wi];
    let d2 = v[2 * words + wi] ^ r3;
    for (let y = 0, idx = 4 * words + wi; y <= size - 5; y++, idx += words) {
      const r4 = v[idx];
      const d3 = r3 ^ r4;
      const w = ~(d0 | d1 | d2 | d3) & valid;
      if (w) score += popcnt(w) + 2 * popcnt(w & dPrev);
      dPrev = d0;
      d0 = d1;
      d1 = d2;
      d2 = d3;
      r3 = r4;
    }
  }
  return score;
}

// N3: count 1011101 finder ratio with 4 light modules before/after, vertical,
// both patterns at once across a 32-column stripe. Both patterns share the
// center `r4 & ~r5 & r6` and are mutually exclusive per bit, so one popcnt
// guarded by `hit !== 0` skips >98% of rows.
function finderPenaltyVertical(m: Mat): number {
  const { size, words, v } = m;
  const tail = size & 31 ? ~(-1 << (size & 31)) : -1;
  let count = 0;
  for (let wi = 0; wi < words; wi++) {
    const valid = wi === words - 1 ? tail : -1;
    // The eleven-row window rolls down the stripe: ten words load once per
    // column, then each row step loads one new word and shifts the rest.
    let i = wi;
    let r0 = v[i];
    let r1 = v[(i += words)];
    let r2 = v[(i += words)];
    let r3 = v[(i += words)];
    let r4 = v[(i += words)];
    let r5 = v[(i += words)];
    let r6 = v[(i += words)];
    let r7 = v[(i += words)];
    let r8 = v[(i += words)];
    let r9 = v[(i += words)];
    for (let y = 0; y <= size - 11; y++) {
      const r10 = v[(i += words)];
      const hit =
        valid &
        r4 &
        ~r5 &
        r6 &
        ((r0 & ~r1 & r2 & r3 & ~(r7 | r8 | r9 | r10)) |
          (~(r0 | r1 | r2 | r3) & r7 & r8 & ~r9 & r10));
      if (hit) count += popcnt(hit);
      r0 = r1;
      r1 = r2;
      r2 = r3;
      r3 = r4;
      r4 = r5;
      r5 = r6;
      r6 = r7;
      r7 = r8;
      r8 = r9;
      r9 = r10;
    }
  }
  return count;
}

// Single column-major pass over `m` computing N1 (vertical runs), N2 (2x2
// boxes, reusing `d3 = a0 ^ a1` and `eqH0` across rows), and N4 (dark ratio).
// Evaluates ~75% of the total penalty without touching the transposed matrix.
function scoreVertBoxesDark(m: Mat, limit: number): number {
  const { size, words, v } = m;
  const tail = size & 31 ? ~(-1 << (size & 31)) : -1;
  const tail2 = ~(-1 << (size - 32 * (words - 1) - 1));
  let runs = 0;
  let boxes = 0;
  let dark = 0;
  for (let wi = 0; wi < words; wi++) {
    const isLast = wi === words - 1;
    const valid = isLast ? tail : -1;
    const bMask = isLast ? tail2 : -1;
    let idx = wi;
    let a0 = v[idx];
    dark += popcnt(a0);
    let eqH0 = ~(a0 ^ ((a0 >>> 1) | (isLast ? 0 : v[idx + 1] << 31)));
    let dPrev = -1;
    let d0 = -1;
    let d1 = -1;
    let d2 = -1;
    for (let y = 1; y < size; y++) {
      idx += words;
      const a1 = v[idx];
      dark += popcnt(a1);
      const d3 = a0 ^ a1;
      const eqH1 = ~(a1 ^ ((a1 >>> 1) | (isLast ? 0 : v[idx + 1] << 31)));
      const bw = ~d3 & eqH0 & eqH1 & bMask;
      if (bw) boxes += popcnt(bw);
      if (y >= 4) {
        const w = ~(d0 | d1 | d2 | d3) & valid;
        if (w) runs += popcnt(w) + 2 * popcnt(w & dPrev);
      }
      dPrev = d0;
      d0 = d1;
      d1 = d2;
      d2 = d3;
      a0 = a1;
      eqH0 = eqH1;
    }
    if (runs + 3 * boxes >= limit) return runs + 3 * boxes;
  }
  const total = size * size;
  const darkSteps = Math.ceil(
    Math.max(0, Math.abs(dark * 100 - total * 50) - total * 5) / (total * 5)
  );
  return runs + 3 * boxes + 10 * darkSteps;
}

function penalty(m: Mat, t: Mat): number {
  transposeMat(m, t);
  const partial = scoreVertBoxesDark(m, Infinity) + runsPenaltyVertical(t);
  return partial + 40 * (finderPenaltyVertical(m) + finderPenaltyVertical(t));
}

function drawInfo(m: Mat, ver: number, ecc: ErrorCorrection, mask: number): void {
  const size = m.size;
  const bits = formatBits(ecc, mask);
  for (let i = 0; i < 15; i++) {
    const bit = (bits >> i) & 1;
    // Copy 1 around the top-left finder (skipping the timing row/column).
    if (i < 6) matSet(m, 8, i, bit);
    else if (i < 8) matSet(m, 8, i + 1, bit);
    else if (i === 8) matSet(m, 7, 8, bit);
    else matSet(m, 14 - i, 8, bit);
    // Copy 2 under the top-right / right of the bottom-left finder.
    if (i < 8) matSet(m, size - 1 - i, 8, bit);
    else matSet(m, 8, size - 15 + i, bit);
  }
  matSet(m, 8, size - 8, 1); // dark module
  if (ver >= 7) {
    const vbits = versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >> i) & 1;
      const x = size - 11 + (i % 3);
      const y = (i / 3) | 0;
      matSet(m, x, y, bit);
      matSet(m, y, x, bit);
    }
  }
}

// Everything the symbol layout alone determines, built once per version and
// reused across encodes: the function-pattern template (data region zero),
// the zigzag placement order as packed (wordIndex << 5 | bitOffset) pixel
// positions, and the 8 mask XOR planes plus their transposes (for scoring
// both orientations without a per-mask transpose). Single slot — workloads
// overwhelmingly encode one version repeatedly; worst case (v40) ~190KB.
type SymCache = {
  ver: number;
  tpl: Int32Array;
  pos: Uint16Array;
  pair: Int32Array;
  planes: Int32Array[];
  planesT: Int32Array[];
  work: [Mat, Mat, Mat, Mat];
};
let symCache: SymCache | undefined;

function buildSymCache(ver: number): SymCache {
  const size = 21 + 4 * (ver - 1);
  const m = mat(size);
  const fun = new Uint8Array(size * size); // 1 = function or reserved cell
  const setF = (x: number, y: number, bit: number) => {
    matSet(m, x, y, bit);
    fun[y * size + x] = 1;
  };
  // Finder patterns + separators (clipped at the edges).
  for (const [fx, fy] of [
    [0, 0],
    [size - 7, 0],
    [0, size - 7],
  ]) {
    for (let dy = -1; dy < 8; dy++) {
      for (let dx = -1; dx < 8; dx++) {
        const x = fx + dx;
        const y = fy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const on =
          dx >= 0 &&
          dx < 7 &&
          dy >= 0 &&
          dy < 7 &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx > 1 && dx < 5 && dy > 1 && dy < 5));
        setF(x, y, on ? 1 : 0);
      }
    }
  }
  // Alignment patterns (skip those overlapping finders).
  const align = alignmentPatterns(ver);
  for (const ay of align) {
    for (const ax of align) {
      if (fun[ay * size + ax]) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const on = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
          setF(ax + dx, ay + dy, on ? 1 : 0);
        }
      }
    }
  }
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    if (!fun[6 * size + i]) setF(i, 6, i % 2 === 0 ? 1 : 0);
    if (!fun[i * size + 6]) setF(6, i, i % 2 === 0 ? 1 : 0);
  }
  // Reserve format / version / dark-module cells at zero (the "test form"
  // that mask penalties are scored on, python-qrcode compatible).
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setF(8, i, 0); // column right of the top-left finder, skip timing
      setF(i, 8, 0); // row under the top-left finder
    }
    if (i < 8) {
      setF(size - 1 - i, 8, 0); // under the top-right finder
      setF(8, size - 1 - i, 0); // right of the bottom-left finder + dark module
    }
  }
  if (ver >= 7) {
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + (i % 3);
      const y = (i / 3) | 0;
      setF(x, y, 0);
      setF(y, x, 0);
    }
  }
  // Zigzag placement order + per-mask XOR planes (data region only).
  const planes: Mat[] = [];
  for (let i = 0; i < 8; i++) planes.push(mat(size));
  const posBuf = new Uint16Array(size * size);
  let n = 0;
  for (let xOffset = size - 1, dir = -1, y = size - 1; xOffset > 0; xOffset -= 2, dir = -dir) {
    if (xOffset === 6) xOffset = 5; // skip the vertical timing column
    for (; ; y += dir) {
      for (let j = 0; j < 2; j++) {
        const x = xOffset - j;
        if (fun[y * size + x]) continue;
        const wi = y * m.words + (x >>> 5);
        posBuf[n++] = (wi << 5) | (x & 31);
        for (let p = 0, mb = maskBits(x, y); mb; p++, mb >>= 1) {
          if (mb & 1) planes[p].v[wi] |= 1 << (x & 31);
        }
      }
      if (y + dir < 0 || y + dir >= size) break;
    }
  }
  // The zigzag fills a two-module column, so consecutive positions mostly
  // sit side by side in one word: such a pair is placed as one 2-bit OR.
  // Entries are (wordIndex << 6 | shift << 1 | 1), or 0 where the pair
  // straddles a word or a function pattern.
  const pair = new Int32Array(n >>> 1);
  for (let i = 0; i + 1 < n; i += 2) {
    const a = posBuf[i];
    const b = posBuf[i + 1];
    if (a >>> 5 === b >>> 5 && (a & 31) === (b & 31) + 1) {
      pair[i >>> 1] = ((a >>> 5) << 6) | ((b & 31) << 1) | 1;
    }
  }
  const planesT = planes.map((p) => {
    const t = mat(size);
    transposeMat(p, t);
    return t.v;
  });
  return {
    ver,
    tpl: m.v,
    pos: posBuf.slice(0, n),
    pair,
    planes: planes.map((p) => p.v),
    planesT,
    work: [mat(size), mat(size), mat(size), mat(size)],
  };
}

// Template copy + data-bit scatter along the cached zigzag order, then mask
// selection: XOR candidates wordwise (lazily for the transpose), score the
// test form, keep the first lowest (deterministic ties, python-qrcode compatible).
function drawSymbol(
  ver: number,
  ecc: ErrorCorrection,
  data: Uint8Array,
  maskIdx?: number,
  test = false
): Mat {
  if (symCache === undefined || symCache.ver !== ver) symCache = buildSymCache(ver);
  const { tpl, pos, pair, planes, planesT, work } = symCache;
  const [m, t, cand, candT] = work;
  const mv = m.v;
  mv.set(tpl);
  const need = Math.min(8 * data.length, pos.length); // trailing remainder bits stay 0
  for (let i = 0; i < need; i += 2) {
    const two = (data[i >>> 3] >>> (6 - (i & 7))) & 3;
    const pr = pair[i >>> 1];
    if (pr & 1) mv[pr >>> 6] |= two << ((pr >>> 1) & 31);
    else if (two) {
      if (two & 2) {
        const p = pos[i];
        mv[p >>> 5] |= 1 << (p & 31);
      }
      if (two & 1) {
        const p = pos[i + 1];
        mv[p >>> 5] |= 1 << (p & 31);
      }
    }
  }
  let mask = maskIdx;
  if (mask === undefined) {
    transposeMat(m, t); // the only transpose per encode; every mask reuses it
    const tv = t.v;
    const cv = cand.v;
    const ctv = candT.v;
    const n = cv.length;
    let bestScore = Infinity;
    for (let p = 0; p < 8; p++) {
      const pv = planes[p];
      for (let i = 0; i < n; i++) cv[i] = mv[i] ^ pv[i];
      let score = scoreVertBoxesDark(cand, bestScore);
      if (score >= bestScore) continue;
      const ptv = planesT[p];
      for (let i = 0; i < n; i++) ctv[i] = tv[i] ^ ptv[i];
      score += runsPenaltyVertical(candT);
      if (score >= bestScore) continue;
      score += 40 * finderPenaltyVertical(cand);
      if (score >= bestScore) continue;
      score += 40 * finderPenaltyVertical(candT);
      if (score < bestScore) {
        bestScore = score;
        mask = p;
      }
    }
  }
  const pv = planes[mask!];
  for (let i = 0; i < mv.length; i++) mv[i] ^= pv[i];
  if (!test) drawInfo(m, ver, ecc, mask!);
  return m;
}

const asNum = (n: unknown, title: string): number => {
  if (typeof n !== 'number')
    throw new TypeError(`"${title}" expected number, got type=${typeof n}`);
  if (!Number.isSafeInteger(n)) throw new RangeError(`"${title}" expected safe integer, got ${n}`);
  return n as number;
};
const asString = (s: unknown, title: string): string => {
  if (typeof s !== 'string')
    throw new TypeError(`"${title}" expected string, got type=${typeof s}`);
  return s;
};

// Exact byte count produced by WHATWG TextEncoder, without allocating the
// encoded buffer. Lone surrogates become the three-byte replacement character.
function utf8Length(str: string, start = 0): number {
  let len = start;
  for (let i = start; i < str.length; i++) {
    const c = str.charCodeAt(i);
    len +=
      c < 0x80
        ? 1
        : c < 0x800
          ? 2
          : c >> 10 === 54 && str.charCodeAt(i + 1) >> 10 === 55
            ? (i++, 4)
            : 3;
  }
  return len;
}

// For ASCII, only the first str.length bytes of UTF8_TMP are valid. Non-ASCII
// falls back to a length check and a cached TextEncoder before allocating bytes.
const UTF8_TMP = /* @__PURE__ */ new Uint8Array(2956);
let utf8Enc: TextEncoder | undefined;
function encodeUtf8(str: string, maxBytes: number): Uint8Array {
  const len = str.length;
  if (len > maxBytes) err('Capacity overflow');
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x80) {
      if (utf8Length(str, i) > maxBytes) err('Capacity overflow');
      return (utf8Enc ??= new TextEncoder()).encode(str);
    }
    UTF8_TMP[i] = c;
  }
  return UTF8_TMP;
}

// Copied from noble/hashes utils.ts.
export function _isBytes(a: unknown): a is Uint8Array {
  // Plain `instanceof Uint8Array` is too strict for some Buffer / proxy / cross-realm cases.
  // The fallback still requires a real ArrayBuffer view, so plain
  // JSON-deserialized `{ constructor: ... }` spoofing is rejected, and
  // `BYTES_PER_ELEMENT === 1` keeps the fallback on byte-oriented views.
  return (
    a instanceof Uint8Array ||
    (ArrayBuffer.isView(a) &&
      a.constructor.name === 'Uint8Array' &&
      'BYTES_PER_ELEMENT' in a &&
      a.BYTES_PER_ELEMENT === 1)
  );
}

// Rendering context: the finished matrix plus output geometry.
// One module-level function per output format, instead of branches inside
// encodeQR: as one function they would share a single V8 optimization unit
// and type-feedback pool, so editing one format's code could slow down
// another format's hot loop. Keep them split.
type Raster = { m: Mat; W: number; border: number; scale: number };

// Control chars come from runtime char codes, never string literals:
// minifiers re-encode a literal '\n' — and constant-fold a bare
// fromCharCode(10) — into a template literal holding a RAW newline
// (1 byte cheaper), splitting every consumer's single-line .min.js.
// The array indirection is opaque enough that the fold is skipped.
const CTRL = [10, 27]; // [newline, ESC]
const NL = /* @__PURE__ */ String.fromCharCode(CTRL[0]);

function renderRaw(r: Raster): boolean[][] {
  const { m, W, border, scale } = r;
  const { size, words, v } = m;
  const blank: boolean[] = new Array(W).fill(false);
  const res: boolean[][] = new Array(W);
  const pad = border * scale;
  for (let y = 0; y < W; y++) res[y] = blank.slice();
  for (let my = 0; my < size; my++) {
    const y = pad + my * scale;
    const row = res[y];
    const base = my * words;
    for (let wi = 0; wi < words; wi++) {
      for (let w = v[base + wi]; w; w &= w - 1) {
        const x = pad + ((wi << 5) + 31 - Math.clz32(w & -w)) * scale;
        for (let s = 0; s < scale; s++) row[x + s] = true;
      }
    }
    for (let s = 1; s < scale; s++) res[y + s] = row.slice();
  }
  return res;
}

// Half-block glyphs by (upper, lower) darkness, and every 4-column pair
// indexed by (top4 << 4) | bot4 (LSB-first, matching Mat's bit packing).
const GLYPH = ['█', '▀', '▄', ' '];
const QUAD: string[] = /* @__PURE__ */ (() => {
  const t: string[] = [];
  for (let i = 0; i < 256; i++) {
    let s = '';
    for (let k = 0; k < 4; k++) s += GLYPH[(((i >>> (4 + k)) & 1) << 1) | ((i >>> k) & 1)];
    t.push(s);
  }
  return t;
})();

function renderAscii(r: Raster): string {
  const { m, W, border, scale } = r;
  const { size, words, v } = m;
  const pad = border * scale;
  const scaled = scale > 1 ? GLYPH.map((g) => g.repeat(scale)) : GLYPH;
  let out = '';
  for (let y = 0; y < W; y += 2) {
    const my0 = ((y / scale) | 0) - border;
    const past = y + 1 >= W; // past the bottom edge reads dark
    const my1 = (((y + 1) / scale) | 0) - border;
    const in0 = my0 >= 0 && my0 < size;
    const in1 = !past && my1 >= 0 && my1 < size;
    const fill = past ? '▀' : '█';
    if (!in0 && !in1) {
      out += fill.repeat(W) + NL;
      continue;
    }
    const side = fill.repeat(pad);
    out += side;
    const b0 = my0 * words;
    const b1 = my1 * words;
    if (scale === 1) {
      const botFill = past ? -1 : 0;
      for (let wi = 0; wi < words; wi++) {
        let w0 = in0 ? v[b0 + wi] : 0;
        let w1 = in1 ? v[b1 + wi] : botFill;
        // Every QR size is 21 + 4*(ver-1) === 1 (mod 4): whole quads + 1 final column.
        const chunks = wi < words - 1 ? 8 : (size & 31) >>> 2;
        for (let c = 0; c < chunks; c++, w0 >>>= 4, w1 >>>= 4)
          out += QUAD[((w0 & 15) << 4) | (w1 & 15)];
        if (wi === words - 1) out += GLYPH[((w0 & 1) << 1) | (w1 & 1)];
      }
    } else {
      const botBit = past ? 1 : 0;
      for (let mx = 0; mx < size; mx++) {
        let g = botBit;
        if (in0 && (v[b0 + (mx >>> 5)] >>> (mx & 31)) & 1) g |= 2;
        if (in1 && (v[b1 + (mx >>> 5)] >>> (mx & 31)) & 1) g |= 1;
        out += scaled[g];
      }
    }
    out += side + NL;
  }
  return out;
}

function renderTerm(r: Raster): string {
  const { m, W, border, scale } = r;
  const { size, words, v } = m;
  const esc = String.fromCharCode(CTRL[1]);
  const blk = `${esc}[40m  ${esc}[0m`;
  const wht = `${esc}[1;47m  ${esc}[0m`;
  const pad = border * scale;
  const edge = (wht.repeat(W) + NL).repeat(pad);
  const side = wht.repeat(pad);
  let out = edge;
  for (let my = 0; my < size; my++) {
    let row = side;
    for (let mx = 0, base = my * words; mx < size; mx++)
      row += ((v[base + (mx >>> 5)] >>> (mx & 31)) & 1 ? blk : wht).repeat(scale);
    out += (row + side + NL).repeat(scale);
  }
  return out + edge;
}

// Character counts of a path coordinate and of a signed move offset, so the
// shorter move command is chosen without building both.
const digits = (n: number): number =>
  n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : String(n).length;
const chars = (d: number): number => (d < 0 ? 1 + digits(-d) : digits(d));

// Finished path commands for the common run: a short run (n < 10) reached by a
// relative move within its row or from the row above, whose start (x >= 10)
// makes `h-n` the shorter way back. Keyed by (dy, dx, n) for one output width
// and run height, so number formatting is paid once per distinct command.
let svgCache: { W: number; h: number; cmds: string[] } | undefined;

function renderSvg(r: Raster, optimize: boolean): string {
  const { m, W, border, scale: h } = r;
  const { size, words, v } = m;
  const pad = border * h;
  // crispEdges: a QR is displayed at arbitrary, often non-integer, scales;
  // anti-aliased module edges blur it without helping any reader.
  let out = `<svg viewBox="0 0 ${W} ${W}" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges">`;
  let pathData = '';
  let prevX = 0;
  let prevY = 0;
  let hasPrev = false;
  if (optimize && (svgCache === undefined || svgCache.W !== W || svgCache.h !== h))
    svgCache = { W, h, cmds: new Array(2 * (2 * W + 1) * 9) };
  const cmds = svgCache?.cmds;
  for (let my = 0, y = pad; my < size; my++, y += h) {
    const base = my * words;
    if (!optimize) {
      for (let sy = 0; sy < h; sy++) {
        for (let wi = 0; wi < words; wi++) {
          for (let w = v[base + wi]; w; w &= w - 1) {
            const xBase = pad + ((wi << 5) + 31 - Math.clz32(w & -w)) * h;
            for (let sx = 0; sx < h; sx++)
              out += `<rect x="${xBase + sx}" y="${y + sy}" width="1" height="1" />`;
          }
        }
      }
      continue;
    }
    // Scan runs in module coordinates, then scale each rectangle once.
    for (let mx = 0; mx < size;) {
      if (!((v[base + (mx >>> 5)] >>> (mx & 31)) & 1)) {
        mx++;
        continue;
      }
      const first = mx++;
      while (mx < size && (v[base + (mx >>> 5)] >>> (mx & 31)) & 1) mx++;
      const start = pad + first * h;
      const n = (mx - first) * h;
      // The shorter move wins, relative on ties.
      const dx = start - prevX;
      const dy = y - prevY;
      const relative = hasPrev && chars(dx) + chars(dy) <= digits(start) + digits(y);
      if (relative && start >= 10 && n < 10 && (dy === 0 || dy === h)) {
        const k = ((dy === 0 ? 0 : 2 * W + 1) + dx + W) * 9 + n - 1;
        let cmd = cmds![k];
        if (cmd === undefined) cmd = cmds![k] = `m${dx} ${dy}h${n}v${h}h-${n}Z`;
        pathData += cmd;
      } else {
        const mv = relative ? `m${dx} ${dy}` : `M${start} ${y}`;
        // Back to the run's start: `H{start}` or `h-{n}`, whichever is shorter.
        const back = digits(start) <= digits(n) ? `H${start}` : `h-${n}`;
        pathData += `${mv}h${n}v${h}${back}Z`;
      }
      prevX = start;
      prevY = y;
      hasPrev = true;
    }
  }
  if (optimize) out += `<path d="${pathData}"/>`;
  return out + '</svg>';
}

const GIF_HDR = /* @__PURE__ */ Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x37, 0x61); // 'GIF87a'

function renderGif(r: Raster): Uint8Array<ArrayBuffer> {
  const { m, W, border, scale } = r;
  const { size, words, v } = m;
  const pixels = W * W;
  const N = 126; // pixels per LZW chunk, 8-bit codes until the next clear
  const fullChunks = Math.floor(pixels / N);
  const tail = pixels % N;
  const out = new Uint8Array(408 + fullChunks * (N + 2) + 2 + tail + 4);
  out.set(GIF_HDR, 0);
  out[6] = out[8] = out[402] = out[404] = W & 0xff;
  out[7] = out[9] = out[403] = out[405] = W >>> 8;
  out[10] = 0xf6;
  out[13] = out[14] = out[15] = 0xff; // palette: 0 = white, 1 = black
  out[397] = 0x2c;
  out[407] = 0x07;
  // Unpack module rows straight into the zero-initialized tail of `out`
  // (skipping border rows/margins), then spread forward chunk by chunk: every
  // chunk lands at or before its source, so the moves never clobber pixels.
  const pad = border * scale;
  const src = out.length - 4 - pixels;
  for (let my = 0, q = src + pad * W; my < size; my++) {
    const base = my * words;
    const rowStart = q;
    let x = rowStart + pad;
    for (let wi = 0; wi < words; wi++) {
      let w = v[base + wi];
      const bits = wi === words - 1 ? size - (wi << 5) : 32;
      if (w === 0) {
        x += bits * scale;
        continue;
      }
      if (scale === 1) {
        for (let b = 0; b < bits; b++, w >>>= 1) out[x++] = w & 1;
      } else {
        for (let b = 0; b < bits; b++, w >>>= 1, x += scale) if (w & 1) out.fill(1, x, x + scale);
      }
    }
    q += W;
    for (let s = 1; s < scale; s++, q += W) out.copyWithin(q, rowStart, rowStart + W);
  }
  let p = 408;
  for (let i = 0, s = src; i < pixels; i += N, s += N) {
    const n = pixels - i < N ? pixels - i : N;
    out[p++] = n + 1;
    out[p++] = 0x80; // LZW clear code
    out.copyWithin(p, s, s + n);
    p += n;
  }
  if (tail === 0) {
    out[p++] = 1;
    out[p++] = 0x80;
  }
  out[p++] = 0x01;
  out[p++] = 0x81; // end of information
  out[p++] = 0x00;
  out[p++] = 0x3b;
  return out;
}

// data-url: the same GIF, base64-wrapped for direct <img src> use.
// toBase64 (ES2026) where the engine has it; chunked fromCharCode.apply + btoa
// elsewhere (avoids iterator-spread overhead and stays below arg-count limits).
function gifDataUrl(gif: Uint8Array): string {
  const g = gif as Uint8Array & { toBase64?: () => string };
  let b64: string;
  if (typeof g.toBase64 === 'function') b64 = g.toBase64();
  else {
    let bin = '';
    for (let i = 0; i < g.length; i += 8192)
      bin += String.fromCharCode.apply(null, g.subarray(i, i + 8192) as unknown as number[]);
    b64 = btoa(bin);
  }
  return 'data:image/gif;base64,' + b64;
}

/**
 * Encodes (creates / generates) a QR code. Same outputs as the main module's
 * `encodeQR` for all supported inputs.
 */
export function encodeQR(text: string, output: 'raw', opts?: QrOpts): boolean[][];
export function encodeQR(
  text: string,
  output: 'ascii' | 'term' | 'svg' | 'data-url',
  opts?: QrOpts
): string;
export function encodeQR(text: string, output: 'gif', opts?: QrOpts): Uint8Array<ArrayBuffer>;
export function encodeQR(
  text: string,
  output: Output = 'raw',
  opts: QrOpts = {}
): boolean[][] | string | Uint8Array {
  // Validate public arguments, including an explicit version, before caller-controlled encoding.
  asString(text, 'text');
  asString(output, 'output');
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  let ver = opts.version;
  if (ver !== undefined) ver = asVersion(ver);
  const ecc = opts.ecc !== undefined ? opts.ecc : 'medium';
  if (!ECC_LEVELS.includes(ecc)) err(`invalid ecc=${ecc}`);
  // 'mixed' opts into multiple segments; the default stays one segment in
  // the smallest single mode (see README "Single Segment Encoding").
  const optEnc = opts.encoding;
  const mixed = optEnc === 'mixed';
  const encoding = (optEnc === undefined || mixed ? detectType(text) : optEnc) as EncodingType;
  if (!MODES[encoding]) err(`invalid encoding=${encoding}`);
  if (optEnc !== undefined && !mixed && encoding !== 'byte') {
    const limit = encoding === 'numeric' ? 10 : ALPHANUMERIC.length;
    for (let i = 0; i < text.length; i++) {
      const v = ALNUM_VAL[text.charCodeAt(i)]; // undefined past 127
      if (!(v >= 0 && v < limit)) {
        const ch = String.fromCodePoint(text.codePointAt(i)!);
        err(`Unknown letter: "${ch}". Allowed: ${ALPHANUMERIC.slice(0, limit)}`);
      }
    }
  }
  if (opts.mask !== undefined && (asNum(opts.mask, 'opts.mask') < 0 || opts.mask > 7))
    err(`invalid mask=${opts.mask}`);
  const textEncoder = opts.textEncoder;
  const end = ver ?? 40;
  let utf8: Uint8Array | undefined;
  if (textEncoder !== undefined) {
    // Byte segments are sized as UTF-8; a custom encoder would change that.
    if (mixed) err('"opts.textEncoder" is not supported with encoding=mixed');
    if (encoding === 'byte') {
      utf8 = textEncoder(text);
      if (!_isBytes(utf8))
        throw new TypeError(`"opts.textEncoder" expected Uint8Array, got type=${typeof utf8}`);
    }
  } else if (text.length * 10 > dataBits(end, ecc) * 3) {
    // Every character costs at least 10/3 bits (numeric): reject impossible
    // built-in payloads before segmenting or UTF-8 scanning.
    err('Capacity overflow');
  }
  if (!mixed && encoding === 'byte' && utf8 === undefined) {
    const lengthBits = MODES.byte[((end + 7) / 17) | 0];
    utf8 = encodeUtf8(text, (dataBits(end, ecc) - 4 - lengthBits) >>> 3);
  }
  let curCls = -1;
  let segs: Segment[] = [];
  let bits = 0;
  for (ver ??= 1; ver <= end; ver++) {
    const cls = ((ver + 7) / 17) | 0;
    if (cls !== curCls) {
      curCls = cls;
      segs = mixed ? segmentText(text, cls) : [{ type: encoding, text, utf8 }];
      bits = 0;
      for (const { type, text: part, utf8: bytes } of segs) {
        const info = MODES[type];
        let len = part.length;
        if (type === 'byte' && bytes !== UTF8_TMP) len = bytes ? bytes.length : utf8Length(part);
        bits += 4 + info[cls] + Math.ceil((len * info[4]) / 6);
      }
    }
    if (bits <= dataBits(ver, ecc)) break;
  }
  if (ver > end) err('Capacity overflow');
  const m = drawSymbol(ver, ecc, encodeSegments(ver, ecc, segs), opts.mask);
  const border = opts.border === undefined ? 2 : asNum(opts.border, 'opts.border');
  // A quiet zone is required (ISO/IEC 18004:2024 §5.3.8). Consumers that
  // need the borderless module matrix (custom-design renderers like qrbtf /
  // cuer) should request border: 1 and slice the padding ring off — the
  // border is added after the symbol is drawn and never affects its content.
  if (border <= 0) throw new RangeError(`invalid border=${border}`);
  const scale = opts.scale === undefined ? 1 : asNum(opts.scale, 'opts.scale');
  if (scale <= 0 || scale > 1024) throw new RangeError(`invalid scale factor: ${scale}`);
  const W = (m.size + 2 * border) * scale;
  // Every renderer does O(W^2) work. Compact outputs can safely use a 4x
  // dimension limit; raw arrays and verbose terminal/SVG strings cannot.
  const maxOutputSize =
    output === 'ascii' || output === 'gif' || output === 'data-url'
      ? MAX_COMPACT_OUTPUT_SIZE
      : MAX_OUTPUT_SIZE;
  if (W > maxOutputSize)
    throw new RangeError(
      `invalid opts: output is ${W}x${W} (max ${maxOutputSize}), reduce border/scale`
    );
  const r: Raster = { m, W, border, scale };
  if (output === 'raw') return renderRaw(r);
  if (output === 'ascii') return renderAscii(r);
  if (output === 'term') return renderTerm(r);
  if (output === 'svg') return renderSvg(r, opts.optimize === undefined ? true : opts.optimize);
  if (output === 'gif') return renderGif(r);
  if (output === 'data-url') return gifDataUrl(renderGif(r));
  return err(`Unknown output: ${output}`);
}

/** Default export alias for {@link encodeQR}. */
export default encodeQR;

// Spec tables and bit-level helpers shared with decode.ts, plus the
// alignment-pattern table for custom-design renderers. The underscore
// marks them as private API: undocumented, may change in any release. Named
// (not bagged in _tests) so decode-only bundles tree-shake per symbol.
export {
  ALPHANUMERIC as _ALPHANUMERIC,
  alignmentPatterns as _alignmentPatterns,
  BYTES as _BYTES,
  ECC_BLOCKS as _ECC_BLOCKS,
  ECC_LEVELS as _ECC_LEVELS,
  GF256 as _GF256,
  WORDS_PER_BLOCK as _WORDS_PER_BLOCK,
  formatBits as _formatBits,
  maskBits as _maskBits,
  popcnt as _popcnt,
  rsCached as _rsCached,
  versionBits as _versionBits,
};

/** Internal helpers exposed for the test suite only. */
export const _tests: {
  mat: typeof mat;
  matGet: typeof matGet;
  penalty: typeof penalty;
  drawSymbol: typeof drawSymbol;
  encodeData: typeof encodeData;
  segmentText: typeof segmentText;
  rsEcc: typeof rsEcc;
  detectType: typeof detectType;
  EC_CODE: typeof EC_CODE;
  versionBits: typeof versionBits;
} = {
  mat,
  matGet,
  penalty,
  drawSymbol,
  encodeData,
  segmentText,
  rsEcc,
  detectType,
  EC_CODE,
  versionBits,
};
