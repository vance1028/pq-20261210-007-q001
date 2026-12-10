import assert from 'node:assert/strict';
import test from 'node:test';
import { agrees, geometry, interpreted, predict } from '../inference/encoding.js';
import { analyze } from '../inference/solve.js';
import { spendLimit } from '../lab/budget.js';
import { coverageReport, explainCandidate } from '../lab/explain.js';
import { recommend } from '../lab/suggest.js';
import { compareWitness } from '../lab/witness.js';
import { combineRecords } from '../protocol/trials.js';
import { candidate, fit, held, makePlan, payloadFor, probe, rawPlan, synthetic } from '../fixtures/bench.js';
import { validatePlan } from '../protocol/plan.js';

const joined = (plan, ids, variant = 1, examples = {}) => combineRecords(plan, [synthetic(plan, ids, variant, examples)]);

test('encoding keeps exact rational arithmetic and correctly decodes large unsigned values', () => {
  const rule = candidate('quarter', 2, 'u32le', 1, 4, -2);
  const frame = Buffer.from('0000ffffffff0000', 'hex');
  assert.deepEqual(interpreted(frame, rule), { raw: 4294967295, numerator: '4294967287', denominator: '4' });
  assert.equal(agrees(4294967295, rule, 1073741822), false);
  assert.equal(predict(-2, rule).toString('hex'), '00000000');
  assert.equal(predict(-1, rule).toString('hex'), '04000000');
  assert.equal(predict(-3, rule), null);
  assert.equal(geometry(rule).mask, 60n);
});

test('signed encodings never replace an unrepresentable reference with modulo output', () => {
  const enc = candidate('i8', 0, 'i8', 2);
  assert.deepEqual(interpreted(Buffer.from([0x80]), enc), { raw: -128, numerator: '-256', denominator: '1' });
  assert.equal(predict(-256, enc).toString('hex'), '80');
  assert.equal(predict(254, enc).toString('hex'), '7f');
  assert.equal(predict(256, enc), null);
  assert.equal(predict(-1, enc), null);
});

test('local candidates do not establish a layout if their byte regions collide', () => {
  const raw = rawPlan({
    fields: [
      { id: 'first', unit: 'mm', candidates: [candidate('one', 1, 'u16le')] },
      { id: 'second', unit: 'mm', candidates: [candidate('two', 2, 'u16be')] },
    ],
    probes: [
      { ...probe('empty', 'fit', 1, 0, 0, 0), reference: { first: 0, second: 0 } },
      { ...probe('validates', 'verify', 1, 1, 0, 0), reference: { first: 0, second: 0 } },
    ],
    minimum: { fit: 1, verify: 1 },
  });
  const plan = validatePlan(raw);
  const trial = joined(plan, ['empty'], 1, { empty: Buffer.alloc(12) });
  const result = analyze(plan, trial);
  assert.equal(result.outcome, 'inconsistent');
  assert.deepEqual(result.fields.map(item => item.surviving), [['one'], ['two']]);
  assert.equal(result.search.overlaps, 1);
  const explanation = explainCandidate(plan, trial, 'first', 'one');
  assert.equal(explanation.status, 'globally-excluded');
  assert.deepEqual(explanation.global.geometryConflicts, [
    { field: 'second', blocked: ['two'], surviving: 1, fullyBlocked: true },
  ]);
  assert.equal(explanation.evidence.otherObservations[0].verdict, 'agrees');
});

test('zero point leaves competing layouts and informative rise precedes equal observations', () => {
  const plan = makePlan();
  const selection = joined(plan, ['zero']);
  const result = analyze(plan, selection);
  assert.equal(result.outcome, 'ambiguous');
  assert.equal(result.search.layoutCount, 18);
  const proposal = recommend(plan, result);
  assert.equal(proposal.reason, 'distinguish-layouts');
  assert.equal(proposal.probes[0].probe, 'rise');
  assert.equal(proposal.reserve.minimum, 5);
  assert.equal(proposal.forFit, 8);
  assert.ok(proposal.probes.every(probe => probe.probe !== 'repeat-zero'));
  assert.ok(proposal.probes.every(probe => probe.role !== 'verify'));
});

test('fit and verification observations have independent effects and a wrong holdout blocks any card', () => {
  const plan = makePlan();
  const first = analyze(plan, joined(plan, fit));
  assert.equal(first.outcome, 'more-evidence');
  assert.equal(first.search.layoutCount, 1);
  assert.deepEqual(first.validation.coverage, { conductance: 0, level: 0, temperature: 0 });
  const actual = plan.probes.find(item => item.id === 'check-low').settings;
  const different = payloadFor({ ...actual, temperature: actual.temperature + 1 });
  const tested = joined(plan, [...fit, ...held], 1, { 'check-low': different });
  const result = analyze(plan, tested);
  assert.equal(result.outcome, 'verification-failed');
  assert.equal(result.search.layoutCount, 1);
  assert.deepEqual(result.fields.find(item => item.id === 'temperature').surviving, ['a-temperature']);
  assert.equal(result.validation.mismatches[0].trial, 'check-low');
  assert.equal(result.validation.mismatches[0].expected, -18);
  assert.equal(result.validation.mismatches[0].actual.numerator, '-17');
  assert.deepEqual(recommend(plan, result).probes, []);
});

test('holdout success cannot act as fitting evidence and a duplicate zero does not extend coverage', () => {
  const plan = makePlan();
  const evidence = joined(plan, ['zero', 'repeat-zero', ...held]);
  const fitAndHeld = analyze(plan, evidence);
  assert.equal(fitAndHeld.outcome, 'ambiguous');
  assert.equal(fitAndHeld.search.layoutCount, 18);
  assert.equal(fitAndHeld.fields.find(item => item.id === 'level').fit, 1);
  assert.equal(fitAndHeld.validation, null);
  const stats = coverageReport(plan, evidence).fields.find(item => item.field === 'level');
  assert.deepEqual(stats.referenceGroups.fit[0].probes, ['repeat-zero', 'zero']);
  assert.deepEqual(stats.referenceGroups.verify.map(item => item.probes), [['check-high'], ['check-low']]);
  assert.equal(stats.pending.find(item => item.id === 'rise').affordable, true);
});

test('recommendation reserves enough for independent coverage before spending on a fitting trial', () => {
  const plan = makePlan({ maxCost: 7 });
  const result = analyze(plan, joined(plan, ['zero']));
  const available = spendLimit(plan, result);
  assert.equal(available.available, 6);
  assert.deepEqual(available.reserve, { status: 'reserved', minimum: 5, probes: ['check-high', 'check-low'] });
  assert.equal(available.forFit, 1);
  const proposal = recommend(plan, result);
  assert.equal(proposal.reason, 'no-affordable-discriminator');
  assert.deepEqual(proposal.probes, []);
  const impossible = makePlan({ maxCost: 5 });
  const limited = recommend(impossible, analyze(impossible, joined(impossible, ['zero'])));
  assert.equal(limited.reserve.status, 'cannot-cover');
  assert.equal(limited.reason, 'verification-budget-unresolved');
});

test('budget reserve handles independent field coverage instead of buying the two cheapest sparse probes', () => {
  const raw = rawPlan();
  raw.minimum.verify = 1;
  raw.probes.find(item => item.id === 'check-low').reference.conductance = null;
  raw.probes.find(item => item.id === 'check-high').reference.level = null;
  raw.probes.push(probe('verify-all', 'verify', 4, 102, 33, 212));
  const plan = validatePlan(raw);
  const result = analyze(plan, joined(plan, fit));
  const budget = spendLimit(plan, result);
  assert.equal(budget.reserve.minimum, 4);
  assert.deepEqual(budget.reserve.probes, ['verify-all']);
  assert.equal(result.shortages.length, 3);
  const completed = analyze(plan, joined(plan, [...fit, 'verify-all']));
  assert.equal(completed.outcome, 'qualified');
});

test('distinguishing candidates reports the exact source bytes and no-reference controls', () => {
  const raw = rawPlan();
  raw.probes.find(item => item.id === 'check-high').reference.level = null;
  raw.minimum.verify = 1;
  const plan = validatePlan(raw);
  const trial = joined(plan, [...fit, ...held]);
  const witness = compareWitness(plan, trial, 'level', 'a-level', 'a-reversed');
  const zero = witness.trials.find(item => item.probe === 'zero');
  const rise = witness.trials.find(item => item.probe === 'rise');
  assert.equal(zero.classification, 'both-agree');
  assert.equal(rise.classification, 'left-only');
  assert.equal(rise.left.bytes.hex, '1701');
  assert.equal(rise.right.numerator, '5889');
  assert.equal(witness.trials.find(item => item.probe === 'check-high').classification, 'unreferenced');
  assert.equal(witness.counts.decisiveFitting, 1);
  const detail = explainCandidate(plan, trial, 'level', 'a-reversed');
  assert.equal(detail.status, 'locally-rejected');
  assert.equal(detail.evidence.disagreements.find(item => item.probe === 'rise').bytes, '1701');
});

test('incomplete candidate exploration remains an explicit unknown', () => {
  const fieldIds = ['a', 'b', 'c', 'd', 'e', 'f'];
  const raw = rawPlan({
    payloadBytes: 32,
    fields: fieldIds.map(id => ({
      id,
      unit: 'mm',
      candidates: Array.from({ length: 20 }, (_, offset) => candidate(`at-${offset}`, offset, 'u8')),
    })),
    probes: [
      { ...probe('zeros', 'fit', 1, 0, 0, 0), reference: Object.fromEntries(fieldIds.map(id => [id, 0])) },
      { ...probe('holdout', 'verify', 1, 1, 0, 0), reference: Object.fromEntries(fieldIds.map(id => [id, 0])) },
    ],
    minimum: { fit: 1, verify: 1 },
  });
  const plan = validatePlan(raw);
  const record = joined(plan, ['zeros'], 1, { zeros: Buffer.alloc(32) });
  const result = analyze(plan, record);
  assert.equal(result.outcome, 'search-limited');
  assert.equal(result.search.complete, false);
  assert.equal(result.search.layoutCount, 512);
  assert.equal(result.validation, null);
  assert.equal(recommend(plan, result).reason, 'search-limited');
  const omittedFromIncidentalSubset = explainCandidate(plan, record, 'a', 'at-19');
  assert.equal(omittedFromIncidentalSubset.status, 'search-undecided');
});
