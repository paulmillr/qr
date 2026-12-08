import { it } from '@paulmillr/jsbt/test.js';
import { deepStrictEqual, throws } from 'node:assert';
import readQR from '../src/decode.ts';
import encodeQR, { _tests as _enc } from '../src/index.ts';
import { matrixToImage } from './utils.ts';

const versionOf = (raw: boolean[][]) => (raw.length - 4 - 17) / 4;
const decode = (raw: boolean[][]) => readQR(matrixToImage(raw, 4));

// Spec bit cost of a segment list for one version class (0: v1-9, 1: v10-26, 2: v27-40).
const LENGTH_BITS = { numeric: [10, 12, 14], alphanumeric: [9, 11, 13], byte: [8, 16, 16] };
const segmentBits = (segs: { type: string; text: string }[], cls: number) => {
  let bits = 0;
  for (const { type, text } of segs) {
    const len = type === 'byte' ? new TextEncoder().encode(text).length : text.length;
    bits += 4 + LENGTH_BITS[type][cls];
    if (type === 'numeric') bits += Math.floor(len / 3) * 10 + [0, 4, 7][len % 3];
    else if (type === 'alphanumeric') bits += Math.floor(len / 2) * 11 + (len % 2) * 6;
    else bits += len * 8;
  }
  return bits;
};

it('mixed: segmented payloads are smaller (issue #42 table)', () => {
  const cases: [string, number, number][] = [
    // QR Platba (SPAYD), ECC medium: version 6 single-mode, 5 segmented
    [
      'SPD*1.0*ACC:CZ5855000000001265098001*AM:480.50*CC:CZK*X-VS:1234567890*MSG:Order 7k2m9x4q8p1w3n5r',
      6,
      5,
    ],
    [
      'SPD*1.0*ACC:CZ9320100000002303167579*AM:15.00*CC:CZK*X-VS:8*MSG:Objednavka w9aabtii3bxya7hlg8cv0gkw',
      6,
      5,
    ],
    [
      'SPD*1.0*ACC:CZ5855000000001265098001*AM:480.50*CC:CZK*X-VS:1234567890*MSG:Order 7k2m9x4q8p1w3n5r for workshop Introduction to baking',
      8,
      7,
    ],
    ['id=' + '1234567890'.repeat(8), 5, 3],
    ['https://example.com/t/' + '1234567890'.repeat(4) + '?ref=a1', 5, 4],
  ];
  for (const [text, single, mixed] of cases) {
    deepStrictEqual(versionOf(encodeQR(text, 'raw', { ecc: 'medium' })), single, text);
    const raw = encodeQR(text, 'raw', { ecc: 'medium', encoding: 'mixed' });
    deepStrictEqual(versionOf(raw), mixed, text);
    deepStrictEqual(decode(raw), text);
  }
});

it('mixed: single-mode texts encode exactly as the default', () => {
  for (const text of [
    '',
    '0',
    '1234567890',
    'HELLO WORLD',
    'hello world',
    'Zürich €5',
    '😀',
    '\ud800 lone',
  ])
    for (const ecc of ['low', 'high'] as const)
      deepStrictEqual(
        encodeQR(text, 'raw', { ecc, encoding: 'mixed' }),
        encodeQR(text, 'raw', { ecc }),
        text
      );
});

it('mixed: segmentation has the fewest bits (exhaustive check)', () => {
  // Every per-character mode assignment of short texts over an alphabet with
  // one character of each class, against the dynamic program's result.
  const alphabet = ['7', 'Q', 'q', 'é', '😀'];
  const modesOf = (ch: string) =>
    /[0-9]/.test(ch)
      ? ['numeric', 'alphanumeric', 'byte']
      : /[A-Z]/.test(ch)
        ? ['alphanumeric', 'byte']
        : ['byte'];
  let seed = 42;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) % n;
  for (let iter = 0; iter < 300; iter++) {
    const chars = Array.from({ length: 1 + rand(8) }, () => alphabet[rand(alphabet.length)]);
    const text = chars.join('');
    for (const cls of [0, 1, 2]) {
      let best = Infinity;
      const walk = (i: number, segs: { type: string; text: string }[]) => {
        if (i === chars.length) return void (best = Math.min(best, segmentBits(segs, cls)));
        for (const type of modesOf(chars[i])) {
          const last = segs[segs.length - 1];
          if (last && last.type === type)
            walk(i + 1, [...segs.slice(0, -1), { type, text: last.text + chars[i] }]);
          else walk(i + 1, [...segs, { type, text: chars[i] }]);
        }
      };
      walk(0, []);
      const segs = _enc.segmentText(text, cls);
      deepStrictEqual(segs.map((s) => s.text).join(''), text);
      deepStrictEqual(segmentBits(segs, cls), best, `${text} class=${cls}`);
    }
  }
});

it('mixed: never a larger version than single mode, and decodes back', () => {
  const pool = '0123456789ABCXYZ $%*+-./:abcxyz@#?=&é€😀';
  const units = Array.from(pool);
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) % n;
  for (let iter = 0; iter < 60; iter++) {
    // Runs of one class, so segments actually form.
    let text = '';
    for (let runs = 1 + rand(6); runs > 0; runs--) {
      const kind = rand(3);
      const set = kind === 0 ? units.slice(0, 10) : kind === 1 ? units.slice(0, 25) : units;
      for (let n = 1 + rand(30); n > 0; n--) text += set[rand(set.length)];
    }
    for (const ecc of ['low', 'medium', 'quartile', 'high'] as const) {
      const raw = encodeQR(text, 'raw', { ecc, encoding: 'mixed' });
      const single = versionOf(encodeQR(text, 'raw', { ecc }));
      if (versionOf(raw) > single) throw new Error(`mixed larger than single: ${text} ${ecc}`);
      deepStrictEqual(decode(raw), text);
    }
  }
});

it('mixed: segment lengths follow the version class', () => {
  // Version 10+ (class 1) has longer length fields, so the split may differ
  // from version 1-9; both must decode back.
  const text = 'ITEM-' + '1234567890'.repeat(30) + '-ok';
  for (const version of [9, 10, 26, 27]) {
    const raw = encodeQR(text, 'raw', { ecc: 'low', version, encoding: 'mixed' });
    deepStrictEqual(versionOf(raw), version);
    deepStrictEqual(decode(raw), text);
  }
});

it('mixed: capacity', () => {
  // Fits only when the digits are numeric-encoded: byte mode needs 5001 bytes
  // (v40-low holds 2953); numeric + byte segments need 16713 bits, more than
  // v33-low's 16568 and within v34-low's 17528.
  const text = '1'.repeat(5000) + 'a';
  throws(() => encodeQR(text, 'raw', { ecc: 'low' }), new Error('Capacity overflow'));
  deepStrictEqual(versionOf(encodeQR(text, 'raw', { ecc: 'low', encoding: 'mixed' })), 34);
  // Explicit version too small for the segments.
  throws(
    () => encodeQR('id=' + '1'.repeat(80), 'raw', { version: 2, encoding: 'mixed' }),
    new Error('Capacity overflow')
  );
  // Rejected before segmenting: even all-numeric text this long cannot fit.
  throws(
    () => encodeQR('a'.repeat(1_000_000), 'raw', { encoding: 'mixed' }),
    new Error('Capacity overflow')
  );
});

it('mixed: custom textEncoder is rejected', () => {
  throws(
    () =>
      encodeQR('abc123', 'raw', {
        encoding: 'mixed',
        textEncoder: (s) => new TextEncoder().encode(s),
      }),
    new Error('"opts.textEncoder" is not supported with encoding=mixed')
  );
});

it.runWhen(import.meta.url);
