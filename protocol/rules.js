import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export class CalibrationError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

export function check(ok, code, message) {
  if (!ok) throw new CalibrationError(code, message);
}

export function shape(value, required, context) {
  check(value && typeof value === 'object' && !Array.isArray(value),
    'INVALID_DOCUMENT', `${context} must be an object`);
  const keys = Object.keys(value);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  const extra = keys.filter(key => !required.includes(key));
  check(!missing.length && !extra.length, 'INVALID_DOCUMENT',
    `${context} has missing fields [${missing}] and extra fields [${extra}]`);
  return value;
}

export function list(value, low, high, name) {
  check(Array.isArray(value) && value.length >= low && value.length <= high,
    'INVALID_DOCUMENT', `${name} must have ${low} to ${high} entries`);
  return value;
}

export function index(value, low, high, name) {
  check(Number.isSafeInteger(value) && value >= low && value <= high,
    'INVALID_DOCUMENT', `${name} must be an integer in [${low}, ${high}]`);
  return value;
}

export function label(value, name) {
  check(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value),
    'INVALID_DOCUMENT', `${name} must be a lowercase identifier`);
  return value;
}

export function digest(value, name = 'digest') {
  check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
    'INVALID_DOCUMENT', `${name} must be a lowercase SHA-256 digest`);
  return value;
}

export function bytesFromHex(value, min, max, name) {
  check(typeof value === 'string' && value.length >= min * 2 && value.length <= max * 2 &&
    /^(?:[0-9a-f]{2})+$/.test(value), 'INVALID_DOCUMENT', `${name} is not lowercase hexadecimal bytes`);
  return Buffer.from(value, 'hex');
}

export function unique(items, key, context) {
  const map = new Map();
  for (const entry of items) {
    const id = key(entry);
    check(!map.has(id), 'INVALID_DOCUMENT', `duplicate ${context}: ${id}`);
    map.set(id, entry);
  }
  return map;
}

export function parse(bytes, context) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new CalibrationError('INVALID_DOCUMENT', `${context} is not valid UTF-8 JSON`, { cause: error });
  }
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export const json = value => Buffer.from(canonical(value) + '\n');
export const sha = content => createHash('sha256').update(content).digest('hex');
export const fingerprint = value => sha(json(value));
export const sortIds = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export async function readBounded(path, max, context) {
  const handle = await open(path, 'r');
  try {
    const initial = await handle.stat();
    check(initial.isFile(), 'INVALID_DOCUMENT', `${context} is not a regular file`);
    check(initial.size <= max, 'INPUT_LIMIT', `${context} exceeds ${max} bytes`);
    const bytes = Buffer.alloc(initial.size);
    let total = 0;
    while (total < bytes.length) {
      const part = await handle.read(bytes, total, bytes.length - total, total);
      check(part.bytesRead > 0, 'INPUT_CHANGED', `${context} was truncated while reading`);
      total += part.bytesRead;
    }
    const end = await handle.stat();
    check(initial.size === end.size && initial.mtimeMs === end.mtimeMs && initial.ctimeMs === end.ctimeMs,
      'INPUT_CHANGED', `${context} changed while reading`);
    return bytes;
  } finally {
    await handle.close();
  }
}
