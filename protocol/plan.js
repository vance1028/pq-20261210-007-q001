import { bytesFromHex, check, fingerprint, index, label, list, readBounded, parse, shape, sortIds, unique } from './rules.js';
import { CHANNELS, PAYLOAD_MAX, PAYLOAD_MIN } from './wire.js';
import { checkReferenceIndependence } from './coverage.js';

export const PLAN_BYTES = 128 * 1024;
export const FIELD_LIMIT = 6;
export const CANDIDATE_LIMIT = 24;
export const PROBE_LIMIT = 64;
export const ROLES = ['fit', 'verify', 'offer'];
export const ENCODINGS = {
  u8: { width: 1, signed: false, endian: 'LE' },
  i8: { width: 1, signed: true, endian: 'LE' },
  u16le: { width: 2, signed: false, endian: 'LE' },
  u16be: { width: 2, signed: false, endian: 'BE' },
  i16le: { width: 2, signed: true, endian: 'LE' },
  i16be: { width: 2, signed: true, endian: 'BE' },
  u32le: { width: 4, signed: false, endian: 'LE' },
  u32be: { width: 4, signed: false, endian: 'BE' },
  i32le: { width: 4, signed: true, endian: 'LE' },
  i32be: { width: 4, signed: true, endian: 'BE' },
};

function candidate(item, size) {
  shape(item, ['id', 'offset', 'encoding', 'scaleNum', 'scaleDen', 'bias'], 'candidate');
  label(item.id, 'candidate ID');
  check(Object.hasOwn(ENCODINGS, item.encoding), 'INVALID_PLAN', `unsupported encoding ${item.encoding}`);
  index(item.offset, 0, size - ENCODINGS[item.encoding].width, 'candidate offset');
  index(item.scaleNum, 1, 1000000, 'scale numerator');
  index(item.scaleDen, 1, 1000000, 'scale denominator');
  index(item.bias, -1000000, 1000000, 'bias');
  return item;
}

function inspectField(item, size) {
  shape(item, ['id', 'unit', 'candidates'], 'field');
  label(item.id, 'field ID');
  label(item.unit, 'unit');
  const candidates = list(item.candidates, 1, CANDIDATE_LIMIT, `${item.id} candidates`)
    .map(entry => candidate(entry, size)).sort(sortIds);
  unique(candidates, value => value.id, `${item.id} candidate ID`);
  unique(candidates, ({ offset, encoding, scaleNum, scaleDen, bias }) =>
    [offset, encoding, scaleNum, scaleDen, bias].join('/'), `${item.id} candidate geometry`);
  return { ...item, candidates };
}

function probe(item, fieldNames) {
  shape(item, ['id', 'role', 'cost', 'settings', 'reference'], 'probe');
  label(item.id, 'probe ID');
  check(ROLES.includes(item.role), 'INVALID_PLAN', `unsupported probe role ${item.role}`);
  index(item.cost, 1, 1000, 'probe cost');
  shape(item.settings, CHANNELS, 'probe settings');
  for (const name of CHANNELS) index(item.settings[name], -1000000, 1000000, name);
  shape(item.reference, fieldNames, 'probe reference');
  for (const field of fieldNames) {
    const value = item.reference[field];
    if (value !== null) index(value, -1000000, 1000000, `reference ${field}`);
  }
  check(Object.values(item.reference).some(value => value !== null), 'INVALID_PLAN',
    `probe ${item.id} has no independently known reference`);
  return item;
}

export function validatePlan(document) {
  shape(document, ['schema', 'id', 'payloadBytes', 'maxCost', 'fields', 'probes', 'minimum'], 'calibration plan');
  check(document.schema === 1, 'INVALID_PLAN', 'only plan schema 1 is supported');
  label(document.id, 'plan ID');
  index(document.payloadBytes, PAYLOAD_MIN, PAYLOAD_MAX, 'payload bytes');
  index(document.maxCost, 1, 64000, 'maximum cost');
  const fields = list(document.fields, 1, FIELD_LIMIT, 'fields')
    .map(item => inspectField(item, document.payloadBytes)).sort(sortIds);
  unique(fields, item => item.id, 'field ID');
  const probes = list(document.probes, 2, PROBE_LIMIT, 'probes')
    .map(item => probe(item, fields.map(field => field.id))).sort(sortIds);
  unique(probes, item => item.id, 'probe ID');
  shape(document.minimum, ['fit', 'verify'], 'minimum evidence');
  for (const role of ['fit', 'verify']) {
    index(document.minimum[role], 1, 24, `minimum ${role}`);
  }
  checkReferenceIndependence(probes, fields, document.minimum);
  return { ...document, fields, probes };
}

export function planIdentity(plan) {
  return fingerprint(plan);
}

export async function readPlan(path) {
  return validatePlan(parse(await readBounded(path, PLAN_BYTES, 'calibration plan'), 'calibration plan'));
}

export function payloadHex(value, plan) {
  return bytesFromHex(value, plan.payloadBytes, plan.payloadBytes, 'payload');
}
