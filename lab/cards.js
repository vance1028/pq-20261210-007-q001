import { analyze } from '../inference/solve.js';
import { interpreted } from '../inference/encoding.js';
import { check, digest, fingerprint, label, shape } from '../protocol/rules.js';
import { payloadHex } from '../protocol/plan.js';
import { FRAME_MAX, HEADER_SIZE, readFrame } from '../protocol/wire.js';
import { bytesFromHex } from '../protocol/rules.js';

export const CARD_LIMIT = 24 * 1024;

function material(plan, record, materials, layout) {
  return {
    schema: 1,
    ...record.identity,
    payloadBytes: plan.payloadBytes,
    materials,
    trials: record.trials.map(trial => ({
      id: trial.id,
      role: trial.definition.role,
      witness: fingerprint(trial.frames),
    })),
    fields: layout.map(({ field, candidate }) => ({
      field,
      unit: plan.fields.find(item => item.id === field).unit,
      candidate,
    })),
  };
}

export function certify(plan, record, materials) {
  const evidence = analyze(plan, record);
  if (evidence.outcome !== 'qualified') {
    return { issued: false, outcome: evidence.outcome, search: evidence.search,
      shortages: evidence.shortages, validation: evidence.validation };
  }
  const data = material(plan, record, materials, evidence.layouts[0]);
  return { issued: true, card: { ...data, id: fingerprint(data) } };
}

export function cardMaterials(document) {
  shape(document, ['schema', 'device', 'build', 'plan', 'payloadBytes', 'materials', 'trials', 'fields', 'id'],
    'reading card');
  check(document.schema === 1, 'INVALID_CARD', 'unsupported card schema');
  label(document.device, 'card device');
  digest(document.id, 'card identity');
  digest(document.plan, 'card plan');
  digest(document.build, 'card build');
  check(Array.isArray(document.materials) && document.materials.length > 0 &&
    document.materials.length <= 32, 'INVALID_CARD', 'reading card has an invalid material index');
  return document.materials.map(id => digest(id, 'card material'));
}

export function verifyCard(document, expected) {
  check(expected.issued && fingerprint(document) === fingerprint(expected.card),
    'CARD_MISMATCH', 'card is not supported by the addressed calibration evidence');
  return expected.card;
}

export function translate(plan, card, raw) {
  const payload = payloadHex(raw, plan);
  return {
    card: card.id,
    device: card.device,
    build: card.build,
    values: card.fields.map(({ field, unit, candidate }) => ({
      field,
      unit,
      ...interpreted(payload, candidate),
    })),
  };
}

export function translateFrame(plan, card, input, expectedBuild) {
  digest(expectedBuild, 'observed build identity');
  check(expectedBuild === card.build, 'CARD_MISMATCH',
    'observed frame belongs to a different instrument build');
  const frame = readFrame(bytesFromHex(input, HEADER_SIZE + 4, FRAME_MAX, 'captured frame'));
  return {
    sequence: frame.seq,
    ...translate(plan, card, frame.payload.toString('hex')),
  };
}

function semanticFields(before, after) {
  const later = new Map(after.fields.map(field => [field.field, field]));
  const earlier = new Map(before.fields.map(field => [field.field, field]));
  const results = [];
  for (const name of [...new Set([...earlier.keys(), ...later.keys()])].sort()) {
    const a = earlier.get(name);
    const b = later.get(name);
    if (!a || !b) {
      results.push({ field: name, kind: a ? 'unavailable-on-candidate' : 'new-field' });
      continue;
    }
    if (a.unit !== b.unit) {
      results.push({ field: name, kind: 'different-units', before: a.unit, after: b.unit });
      continue;
    }
    const { id: ignoreA, ...before } = a.candidate;
    const { id: ignoreB, ...after } = b.candidate;
    const kind = fingerprint(before) === fingerprint(after) ? 'same-reading-rule' : 'reader-change';
    results.push({ field: name, kind, unit: a.unit, before, after });
  }
  return results;
}

export function compareCards(before, after) {
  check(before.device === after.device, 'CARD_MISMATCH', 'cards are for different instruments');
  const fields = semanticFields(before, after);
  const byteSizeChanges = before.payloadBytes !== after.payloadBytes;
  return {
    baseline: before.id,
    candidate: after.id,
    changedBuild: before.build !== after.build,
    byteSizeChanges,
    readerCompatible: !byteSizeChanges && fields.every(field => field.kind === 'same-reading-rule'),
    fields,
  };
}
