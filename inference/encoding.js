import { ENCODINGS } from '../protocol/plan.js';

function rawBounds(encoding) {
  const width = encoding.width * 8;
  return encoding.signed ? [-(2 ** (width - 1)), 2 ** (width - 1) - 1] : [0, 2 ** width - 1];
}

export function geometry(candidate) {
  const { width } = ENCODINGS[candidate.encoding];
  return {
    start: candidate.offset,
    end: candidate.offset + width,
    mask: ((1n << BigInt(width)) - 1n) << BigInt(candidate.offset),
  };
}

export function rawValue(payload, candidate) {
  const { signed, endian, width } = ENCODINGS[candidate.encoding];
  const { offset } = candidate;
  return signed ? payload['readInt' + endian](offset, width) :
    payload['readUInt' + endian](offset, width);
}

export function numerator(raw, candidate) {
  return BigInt(raw) * BigInt(candidate.scaleNum) + BigInt(candidate.bias) * BigInt(candidate.scaleDen);
}

export function agrees(raw, candidate, reference) {
  return numerator(raw, candidate) === BigInt(reference) * BigInt(candidate.scaleDen);
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a < 0n ? -a : a;
}

export function interpreted(payload, candidate) {
  const raw = rawValue(payload, candidate);
  const value = numerator(raw, candidate);
  const denominator = BigInt(candidate.scaleDen);
  const divisor = gcd(value, denominator);
  return { raw, numerator: (value / divisor).toString(), denominator: (denominator / divisor).toString() };
}

export function predict(reference, candidate) {
  const scaled = (BigInt(reference) - BigInt(candidate.bias)) * BigInt(candidate.scaleDen);
  const coef = BigInt(candidate.scaleNum);
  if (scaled % coef !== 0n) return null;
  const { width, endian, signed } = ENCODINGS[candidate.encoding];
  const [minimum, maximum] = rawBounds({ width, signed });
  const raw = scaled / coef;
  if (raw < BigInt(minimum) || raw > BigInt(maximum)) return null;
  const encoded = Buffer.alloc(width);
  if (signed) encoded['writeInt' + endian](Number(raw), 0, width);
  else encoded['writeUInt' + endian](Number(raw), 0, width);
  return encoded;
}

export function findDisagreement(payload, field, candidate, reference) {
  if (reference === null) return null;
  const raw = rawValue(payload, candidate);
  if (agrees(raw, candidate, reference)) return null;
  return { field, candidate: candidate.id, expected: reference, actual: interpreted(payload, candidate) };
}
