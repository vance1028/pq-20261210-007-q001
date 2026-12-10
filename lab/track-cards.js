import { analyzeTrajectories, trajectoryFingerprint } from '../inference/trajectory.js';
import { interpreted } from '../inference/encoding.js';
import { bytesFromHex, check, digest, fingerprint, label, shape } from '../protocol/rules.js';
import { payloadHex } from '../protocol/plan.js';
import { FRAME_MAX, HEADER_SIZE, readFrame } from '../protocol/wire.js';

export const TRACK_CARD_LIMIT = 32 * 1024;
const STATES = ['anchor', 'up', 'down'];

function candidateObject(plan, fieldId, candidateId) {
  const field = plan.fields.find(entry => entry.id === fieldId);
  const candidate = field?.candidates.find(entry => entry.id === candidateId);
  check(candidate, 'CARD_MISMATCH', `card names unknown candidate ${fieldId}/${candidateId}`);
  return candidate;
}

function readings(plan, field) {
  const entries = [];
  for (const state of STATES) {
    const candidateId = field.determination[state];
    if (candidateId === null || candidateId === undefined) continue;
    const verifiedBy = field.verified[state];
    entries.push({
      state,
      candidate: candidateObject(plan, field.field, candidateId),
      directionDependent: field.stateSwitch && state !== 'anchor',
      independentlyVerified: verifiedBy.length > 0,
      verifiedBy,
    });
  }
  return entries;
}

function cardMaterial(plan, record, materials, analysis) {
  return {
    schema: 1,
    kind: 'trajectory-reading-card',
    ...record.identity,
    payloadBytes: plan.payloadBytes,
    materials,
    trajectories: record.trajectories.map(trajectory => ({
      id: trajectory.id,
      anchored: trajectory.anchored,
      role: trajectory.role,
      reversal: trajectory.reversal,
      witness: trajectoryFingerprint(trajectory),
    })),
    fields: analysis.fields.map(field => ({
      field: field.field,
      unit: field.unit,
      directionDependent: field.stateSwitch,
      readings: readings(plan, field),
    })),
  };
}

export function certifyTrajectory(plan, record, materials) {
  const analysis = analyzeTrajectories(plan, record);
  if (analysis.outcome !== 'qualified') {
    return {
      issued: false,
      outcome: analysis.outcome,
      ambiguousStates: analysis.ambiguousStates,
      verificationGaps: analysis.verificationGaps,
      anchorGap: analysis.anchorGap,
    };
  }
  const card = cardMaterial(plan, record, materials, analysis);
  return { issued: true, analysis, card: { ...card, id: fingerprint(card) } };
}

export function trackCardMaterials(document) {
  shape(document,
    ['schema', 'kind', 'device', 'build', 'plan', 'payloadBytes', 'materials', 'trajectories', 'fields', 'id'],
    'trajectory reading card');
  check(document.schema === 1 && document.kind === 'trajectory-reading-card',
    'INVALID_CARD', 'unsupported trajectory card schema');
  label(document.device, 'card device');
  digest(document.id, 'card identity');
  digest(document.plan, 'card plan');
  digest(document.build, 'card build');
  check(Array.isArray(document.materials) && document.materials.length > 0 &&
    document.materials.length <= 32, 'INVALID_CARD', 'trajectory card has an invalid material index');
  return document.materials.map(id => digest(id, 'card material'));
}

export function verifyTrackCard(document, expected) {
  check(expected.issued && fingerprint(document) === fingerprint(expected.card),
    'CARD_MISMATCH', 'card is not supported by the addressed trajectory evidence');
  return expected.card;
}

function eligibleEntry(card, fieldName, direction) {
  const field = card.fields.find(entry => entry.field === fieldName);
  check(field, 'CARD_MISMATCH', `card does not cover field ${fieldName}`);
  const entry = field.readings.find(item => item.state === direction);
  check(entry, 'DIRECTION_UNVERIFIED',
    `field ${fieldName} has no established reading for direction ${direction}`);
  check(entry.independentlyVerified, 'DIRECTION_UNVERIFIED',
    `field ${fieldName} direction ${direction} was never independently verified`);
  return entry;
}

export function translateTrack(plan, card, raw, direction) {
  label(direction, 'reading direction');
  check(STATES.includes(direction), 'ARGUMENTS', 'direction must be one of anchor, up, down');
  const payload = payloadHex(raw, plan);
  return {
    card: card.id,
    device: card.device,
    build: card.build,
    direction,
    values: card.fields.map(({ field, unit }) => {
      const entry = eligibleEntry(card, field, direction);
      return { field, unit, direction, ...interpreted(payload, entry.candidate) };
    }),
  };
}

export function translateTrackFrame(plan, card, input, expectedBuild, direction) {
  digest(expectedBuild, 'observed build identity');
  check(expectedBuild === card.build, 'CARD_MISMATCH',
    'observed frame belongs to a different instrument build');
  const frame = readFrame(bytesFromHex(input, HEADER_SIZE + 4, FRAME_MAX, 'captured frame'));
  return {
    sequence: frame.seq,
    ...translateTrack(plan, card, frame.payload.toString('hex'), direction),
  };
}
