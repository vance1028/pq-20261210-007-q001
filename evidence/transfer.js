import { CARD_LIMIT, cardMaterials, certify, verifyCard } from '../lab/cards.js';
import { PLAN_BYTES, validatePlan } from '../protocol/plan.js';
import { combineRecords, RECORD_BYTES, validateRecord } from '../protocol/trials.js';
import { check, digest, fingerprint, json, parse, readBounded, shape } from '../protocol/rules.js';

export const MAX_MATERIALS = 32;
const MAX_DOCUMENT = MAX_MATERIALS * (PLAN_BYTES + RECORD_BYTES + 32 * 1024) + CARD_LIMIT + 32 * 1024;

function packageContent(data) {
  const { proof, ...manifest } = data;
  check(fingerprint(manifest) === proof, 'TRANSFER_INTEGRITY', 'package identity does not match its contents');
  return manifest;
}

function expectSimilar(a, b, context) {
  check(a.length === b.length && a.every((entry, index) => entry === b[index]),
    'TRANSFER_INTEGRITY', context);
}

function openMaterial(item) {
  shape(item, ['id', 'bundle'], 'portable source bundle');
  digest(item.id, 'portable capture digest');
  check(fingerprint(item.bundle) === item.id, 'TRANSFER_INTEGRITY',
    `portable capture ${item.id} has different bytes`);
  shape(item.bundle, ['schema', 'plan', 'record'], 'portable capture');
  check(item.bundle.schema === 1, 'TRANSFER_INTEGRITY', 'unsupported portable capture schema');
  const plan = validatePlan(item.bundle.plan);
  const record = validateRecord(item.bundle.record, plan);
  check(fingerprint({ schema: 1, plan, record: {
    ...record.identity,
    trials: record.trials.map(({ id, frame }) => ({ id, frame })),
  } }) === item.id, 'TRANSFER_INTEGRITY', 'portable capture is not normalized');
  return { id: item.id, plan, record };
}

export function verifyTransfer(document) {
  shape(document, ['schema', 'cardFile', 'card', 'sources', 'proof'], 'portable calibration package');
  check(document.schema === 1, 'TRANSFER_INTEGRITY', 'unsupported package schema');
  digest(document.proof, 'package identity');
  const data = packageContent(document);
  digest(data.cardFile, 'portable card digest');
  check(fingerprint(data.card) === data.cardFile, 'TRANSFER_INTEGRITY', 'portable card digest disagrees');
  const desired = cardMaterials(data.card);
  check(Array.isArray(data.sources) && data.sources.length > 0 && data.sources.length <= MAX_MATERIALS,
    'TRANSFER_INTEGRITY', 'portable package has an invalid capture inventory');
  const sourceIds = data.sources.map(item => digest(item?.id, 'portable capture digest'));
  expectSimilar([...new Set(desired)].sort(), desired, 'card capture identities are repeated or out of order');
  expectSimilar(sourceIds, desired, 'portable captures differ from the card inventory');
  const sources = data.sources.map(openMaterial);
  const plan = sources[0].plan;
  const record = combineRecords(plan, sources.map(source => source.record));
  const card = verifyCard(data.card, certify(plan, record, desired));
  return { proof: document.proof, plan, record, card, sources };
}

export async function readTransfer(path) {
  return parse(await readBounded(path, MAX_DOCUMENT, 'portable calibration package'), 'portable calibration package');
}

export async function exportTransfer(archive, id) {
  const { card } = await archive.useCard(id);
  const sources = [];
  for (const material of card.materials) {
    sources.push({ id: material, bundle: await archive.exportCapture(material) });
  }
  const data = { schema: 1, cardFile: id, card, sources };
  check(json(data).length < MAX_DOCUMENT - 100, 'INPUT_LIMIT', 'portable archive exceeds its byte limit');
  return { ...data, proof: fingerprint(data) };
}

export async function importTransfer(archive, document) {
  const checked = verifyTransfer(document);
  const current = new Set();
  for (const item of checked.sources) {
    const submitted = await archive.submit(item.plan, item.record);
    check(submitted.id === item.id, 'TRANSFER_INTEGRITY', 'portable capture does not round trip');
    if (!submitted.reused) current.add(item.id);
  }
  const saved = await archive.issue(checked.card.materials);
  check(saved.issued && saved.saved === document.cardFile, 'TRANSFER_INTEGRITY',
    'verified card does not round trip');
  return { proof: checked.proof, card: saved.saved, captured: checked.sources.length,
    newCaptures: current.size, reusedCard: saved.reused };
}
