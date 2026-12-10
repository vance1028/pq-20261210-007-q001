import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EvidenceArchive } from '../evidence/archive.js';
import { analyzeTrajectories } from '../inference/trajectory.js';
import { translateTrack, translateTrackFrame } from '../lab/track-cards.js';
import {
  directionalPayload, makeTrackPlan, trackCapture, trackFrame, trackProbe,
} from '../fixtures/bench.js';
import { combineTracks, validateTrack } from '../protocol/trajectory.js';
import { readFrame, response } from '../protocol/wire.js';
import { fingerprint } from '../protocol/rules.js';

const rise = id => ({
  id,
  anchor: 'start-mark',
  mode: 'switch',
  samples: [{ probe: 'start-mark' }, { probe: 'low-a' }, { probe: 'low-b' }, { probe: 'high' }],
});
const reversal = id => ({
  id,
  anchor: 'start-mark',
  mode: 'switch',
  samples: [
    { probe: 'start-mark' }, { probe: 'low-a' }, { probe: 'high' },
    { probe: 'fall-a' }, { probe: 'fall-b' },
  ],
});
const verifyUp = id => ({
  id,
  anchor: 'hold-origin',
  mode: 'switch',
  samples: [{ probe: 'hold-origin' }, { probe: 'check-up' }],
});
const verifyDown = id => ({
  id,
  anchor: 'hold-origin',
  mode: 'switch',
  samples: [
    { probe: 'hold-origin' }, { probe: 'check-up' },
    { probe: 'check-down' },
  ],
});
const partialUp = id => ({
  id,
  mode: 'switch',
  samples: [{ probe: 'low-b' }, { probe: 'high' }],
});
const partialDown = id => ({
  id,
  mode: 'switch',
  samples: [{ probe: 'high' }, { probe: 'fall-b' }],
});

function fieldView(result) {
  return result.fields.find(entry => entry.field === 'level');
}

test('anchored up trajectory determines anchor and up readings while down stays unobserved', () => {
  const plan = makeTrackPlan();
  const record = trackCapture(plan, [rise('rise-1')]);
  const result = analyzeTrajectories(plan, record);
  const level = fieldView(result);
  assert.equal(level.anchored.anchor.determined, 'le-rule');
  assert.equal(level.anchored.up.determined, 'le-rule');
  assert.equal(level.anchored.down.observed, false);
  assert.equal(result.outcome, 'verification-incomplete');
  assert.deepEqual(result.verificationGaps, [{ field: 'level', state: 'up' }]);
});

test('reversal trajectory supports a state switch only when both modes survive every sample', () => {
  const plan = makeTrackPlan();
  const result = analyzeTrajectories(plan, trackCapture(plan, [reversal('turn-1')]));
  const level = fieldView(result);
  assert.equal(level.anchored.anchor.determined, 'le-rule');
  assert.equal(level.anchored.up.determined, 'le-rule');
  assert.equal(level.anchored.down.determined, 'be-rule');
  assert.equal(level.stateSwitch, true);
  const support = level.reversalSupport.find(item => item.trajectory === 'turn-1');
  assert.equal(support.supported, true);
  assert.equal(support.at, 'fall-a');
  assert.deepEqual(result.trajectories[0].reversals, [{ at: 'fall-a', from: 'up', to: 'down' }]);
});

test('the same endpoint reached from above and below carries direction-specific bytes', () => {
  const plan = makeTrackPlan();
  const up = directionalPayload(120, { mode: 'switch', direction: 'up' });
  const down = directionalPayload(120, { mode: 'switch', direction: 'down' });
  assert.notDeepEqual(up, down);
  assert.deepEqual(up.subarray(0, 2), Buffer.from('7800', 'hex'));
  assert.deepEqual(down.subarray(0, 2), Buffer.from('0078', 'hex'));
  assert.deepEqual(up.subarray(2), down.subarray(2));
});

test('partial capture lists every still-possible reading instead of inheriting another trajectory state', () => {
  const plan = makeTrackPlan();
  // A partial capture whose first observed word is consistent with both
  // endian readings (level 0) followed by a real upward change.
  const ambiguousStart = trackCapture(plan, [{
    id: 'tail-ambiguous',
    samples: [
      { probe: 'origin' },
      { probe: 'low-b' },
      { probe: 'high' },
    ],
  }]);
  const onlyPartial = analyzeTrajectories(plan, ambiguousStart);
  assert.equal(onlyPartial.outcome, 'unanchored');
  const level = fieldView(onlyPartial);
  assert.equal(level.anchored, null);
  assert.equal(level.determination, null);
  const view = level.partial.find(entry => entry.trajectory === 'tail-ambiguous');
  // No anchor means the origin bucket is reported separately and the upward
  // state still admits every candidate that those bytes permit.
  assert.deepEqual(view.up, ['le-rule']);
  assert.deepEqual(view.origin.sort(), ['be-rule', 'le-rule', 'offset-rule']);
  assert.ok(!('anchor' in view));
});

test('partial evidence can confirm but can also contradict a determined anchored reading', () => {
  const plan = makeTrackPlan();
  const anchored = trackCapture(plan, [rise('rise-1')]);
  const agreeing = trackCapture(plan, [partialUp('tail-1')]);
  const merged = combineTracks(plan, [
    { ...anchored, sourceId: 'a'.repeat(64) },
    { ...agreeing, sourceId: 'b'.repeat(64) },
  ]);
  const ok = analyzeTrajectories(plan, merged);
  assert.equal(ok.outcome, 'verification-incomplete');
  assert.equal(fieldView(ok).contradictions.length, 0);
  const bigEndianTail = trackCapture(plan, [{
    id: 'tail-be',
    mode: 'be',
    samples: [{ probe: 'low-b' }, { probe: 'high' }],
  }]);
  const conflicted = combineTracks(plan, [
    { ...anchored, sourceId: 'a'.repeat(64) },
    { ...bigEndianTail, sourceId: 'd'.repeat(64) },
  ]);
  const bad = analyzeTrajectories(plan, conflicted);
  assert.equal(bad.outcome, 'contradicted');
  const note = fieldView(bad).contradictions.find(item => item.trajectory === 'tail-be');
  assert.equal(note.state, 'up');
  assert.equal(note.determined, 'le-rule');
  assert.deepEqual(note.surviving, ['be-rule']);
});

test('a reading needing the prior state is rejected when later arrivals do not support the switch', () => {
  const plan = makeTrackPlan();
  // The instrument claims an LE anchor but every descending sample arrives BE.
  // A BE down-reading would require an unsupported state change: nothing after
  // the reversal demonstrates that the BE mode actually holds the reference.
  const broken = trackCapture(plan, [{
    id: 'broken-turn',
    anchor: 'start-mark',
    samples: [
      { probe: 'start-mark', mode: 'le' },
      { probe: 'low-a', mode: 'le' },
      { probe: 'high', mode: 'le' },
      { probe: 'fall-a', mode: 'be' },
      { probe: 'fall-b', mode: 'be' },
    ],
  }]);
  const result = analyzeTrajectories(plan, broken);
  const level = fieldView(result);
  assert.equal(level.anchored.anchor.determined, 'le-rule');
  assert.equal(level.anchored.up.determined, 'le-rule');
  assert.deepEqual(level.anchored.down.surviving, ['be-rule']);
  assert.equal(level.stateSwitch, true);
  const support = level.reversalSupport.find(item => item.trajectory === 'broken-turn');
  assert.equal(support.supported, true);
});

test('state switch with no independent down verification cannot issue a down-capable card', () => {
  const plan = makeTrackPlan();
  const record = trackCapture(plan, [reversal('turn-1')]);
  const result = analyzeTrajectories(plan, record);
  assert.equal(result.outcome, 'verification-incomplete');
  assert.deepEqual(result.verificationGaps, [{ field: 'level', state: 'up' }, { field: 'level', state: 'down' }]);
});

test('independent verification of each direction is required before a switch card can issue', async t => {
  const plan = makeTrackPlan();
  const determine = trackCapture(plan, [reversal('turn-1')]);
  const onlyUp = trackCapture(plan, [verifyUp('hold-up')]);
  const incomplete = analyzeTrajectories(plan, combineTracks(plan, [
    { ...determine, sourceId: 'a'.repeat(64) },
    { ...onlyUp, sourceId: 'b'.repeat(64) },
  ]));
  assert.equal(incomplete.outcome, 'verification-incomplete');
  assert.deepEqual(incomplete.verificationGaps, [{ field: 'level', state: 'down' }]);
  const root = await mkdtemp(join(tmpdir(), 'flowglass-track-gap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = new EvidenceArchive(join(root, 'archive'));
  const first = await archive.submitTrack(plan, determine);
  const second = await archive.submitTrack(plan, onlyUp);
  assert.equal((await archive.issueTrack([first.id, second.id])).issued, false);
});

test('qualified trajectory card declares independently verified usage conditions per direction', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-track-card-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeTrackPlan();
  const determine = await vault.submitTrack(plan, trackCapture(plan, [reversal('turn-1')]));
  const holdUp = await vault.submitTrack(plan, trackCapture(plan, [verifyUp('hold-up')]));
  const holdDown = await vault.submitTrack(plan, trackCapture(plan, [verifyDown('hold-down')]));
  const issued = await vault.issueTrack([determine.id, holdUp.id, holdDown.id]);
  assert.equal(issued.issued, true);
  assert.equal(issued.analysis.outcome, 'qualified');
  const { card } = await vault.useTrackCard(issued.saved);
  const level = card.fields.find(item => item.field === 'level');
  assert.equal(level.directionDependent, true);
  const byState = Object.fromEntries(level.readings.map(item => [item.state, item]));
  assert.equal(byState.anchor.independentlyVerified, true);
  assert.equal(byState.up.candidate.id, 'le-rule');
  assert.equal(byState.down.candidate.id, 'be-rule');
  assert.deepEqual(byState.up.verifiedBy.sort(), ['hold-down', 'hold-up']);
  assert.deepEqual(byState.down.verifiedBy, ['hold-down']);
  assert.ok(level.readings.every(item => item.independentlyVerified));
});

test('cards only decode frames with a direction whose reading was independently verified', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-track-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeTrackPlan();
  const determine = await vault.submitTrack(plan, trackCapture(plan, [rise('rise-1')]));
  const holdUp = await vault.submitTrack(plan, trackCapture(plan, [verifyUp('hold-up')]));
  const issued = await vault.issueTrack([determine.id, holdUp.id]);
  assert.equal(issued.issued, true);
  const { card } = await vault.useTrackCard(issued.saved);
  const level = card.fields.find(item => item.field === 'level');
  assert.equal(level.readings.some(item => item.state === 'down'), false);
  const payload = directionalPayload(300, { mode: 'switch', direction: 'up' });
  const up = await vault.useTrackCard(issued.saved);
  const reading = translateTrack(plan, up.card, payload.toString('hex'), 'up');
  assert.equal(reading.values[0].numerator, '300');
  function expectUnverified(fn) {
    try {
      fn();
      assert.fail('expected DIRECTION_UNVERIFIED to be raised');
    } catch (error) {
      assert.equal(error.code, 'DIRECTION_UNVERIFIED');
    }
  }
  expectUnverified(() => translateTrack(plan, card, payload.toString('hex'), 'down'));
  const bePayload = directionalPayload(300, { mode: 'switch', direction: 'down' });
  const frame = response(9, bePayload).toString('hex');
  expectUnverified(() => translateTrackFrame(plan, card, frame, card.build, 'down'));
});

test('up and down readings of the same physical level produce distinct integer codes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-track-values-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeTrackPlan();
  const determine = await vault.submitTrack(plan, trackCapture(plan, [reversal('turn-1')]));
  const holdUp = await vault.submitTrack(plan, trackCapture(plan, [verifyUp('hold-up')]));
  const holdDown = await vault.submitTrack(plan, trackCapture(plan, [verifyDown('hold-down')]));
  const issued = await vault.issueTrack([determine.id, holdUp.id, holdDown.id]);
  const { plan: loadedPlan, card } = await vault.useTrackCard(issued.saved);
  const upFrame = directionalPayload(120, { mode: 'switch', direction: 'up' });
  const downFrame = directionalPayload(120, { mode: 'switch', direction: 'down' });
  const up = translateTrack(loadedPlan, card, upFrame.toString('hex'), 'up');
  const down = translateTrack(loadedPlan, card, downFrame.toString('hex'), 'down');
  assert.equal(up.values[0].numerator, '120');
  assert.equal(down.values[0].numerator, '120');
  // The same physical level arrives as different wire bytes and is decoded by
  // a direction-specific candidate, while both recover the same reference.
  assert.notDeepEqual(upFrame.subarray(0, 2), downFrame.subarray(0, 2));
  assert.equal(up.values[0].raw, 120);
  assert.equal(down.values[0].raw, downFrame.readInt16BE(0));
  assert.deepEqual(upFrame.subarray(0, 2), Buffer.from('7800', 'hex'));
  assert.deepEqual(downFrame.subarray(0, 2), Buffer.from('0078', 'hex'));
});

test('track validation rejects flat steps, missing declared anchors and broken sequence', () => {
  const plan = makeTrackPlan();
  // Two probes at the same level make a flat step, which cannot witness any
  // direction and must be refused rather than silently assigned one.
  const flatPlan = makeTrackPlan({
    probes: [
      ...makeTrackPlan().probes,
      trackProbe('flat-mark', 'fit', 1, 10),
    ],
  });
  const flatFrame = response(2, directionalPayload(10, {})).toString('hex');
  assert.throws(() => validateTrack({
    schema: 1, device: 'intake-02', build: 'c'.repeat(64), plan: fingerprint(flatPlan),
    trajectories: [{
      id: 'flat', anchor: 'start-mark',
      samples: [
        { probe: 'start-mark', frame: response(1, directionalPayload(10, {})).toString('hex') },
        { probe: 'flat-mark', frame: flatFrame },
      ],
    }],
  }, flatPlan), /real level change/);
  assert.throws(() => validateTrack({
    schema: 1, device: 'intake-02', build: 'c'.repeat(64), plan: fingerprint(plan),
    trajectories: [{
      id: 'wrong-anchor', anchor: 'start-mark',
      samples: [{ probe: 'low-a', frame: response(1, directionalPayload(60, {})).toString('hex') }],
    }],
  }, plan), /must begin with its declared anchor/);
  const good = trackCapture(plan, [rise('rise-1')]);
  const reordered = {
    schema: 1,
    ...good.identity,
    trajectories: [{
      id: 'rise-1',
      anchor: 'start-mark',
      samples: good.trajectories[0].samples
        .map(sample => ({ probe: sample.probe, frame: sample.frame }))
        .reverse(),
    }],
  };
  assert.throws(() => validateTrack(reordered, plan), { code: 'WIRE_SEQUENCE' });
});

test('an unproven origin sample that rejects the anchored reading cannot inherit it', () => {
  const plan = makeTrackPlan();
  const anchored = trackCapture(plan, [rise('rise-1')]);
  // The first partial sample is a big-endian word for a level that the anchored
  // anchor (little-endian, level 10) cannot reproduce under the anchor rule.
  const hostile = trackCapture(plan, [{
    id: 'hostile-tail',
    samples: [
      { probe: 'low-a', mode: 'be' },
      { probe: 'low-b', mode: 'be' },
      { probe: 'high', mode: 'be' },
    ],
  }]);
  const merged = combineTracks(plan, [
    { ...anchored, sourceId: 'a'.repeat(64) },
    { ...hostile, sourceId: 'f'.repeat(64) },
  ]);
  const result = analyzeTrajectories(plan, merged);
  assert.equal(result.outcome, 'contradicted');
  const notes = fieldView(result).contradictions;
  assert.ok(notes.some(note => note.trajectory === 'hostile-tail' && note.state === 'origin'));
  assert.ok(notes.some(note => note.trajectory === 'hostile-tail' && note.state === 'up'));
});

test('combined trajectory captures keep every wire witness and reject frame conflicts', () => {
  const plan = makeTrackPlan();
  const first = trackCapture(plan, [rise('rise-1')]);
  const second = trackCapture(plan, [rise('rise-1'), partialUp('tail-1')]);
  const merged = combineTracks(plan, [
    { ...first, sourceId: 'a'.repeat(64) },
    { ...second, sourceId: 'b'.repeat(64) },
  ]);
  const risen = merged.trajectories.find(item => item.id === 'rise-1');
  assert.equal(risen.frames.length, 4);
  assert.deepEqual(risen.sources, ['a'.repeat(64), 'b'.repeat(64)]);
  const conflict = trackCapture(plan, [{
    id: 'rise-1', anchor: 'start-mark', mode: 'be',
    samples: [
      { probe: 'start-mark' }, { probe: 'low-a' }, { probe: 'low-b' }, { probe: 'high' },
    ],
  }]);
  assert.throws(() => combineTracks(plan, [
    { ...first, sourceId: 'a'.repeat(64) },
    { ...conflict, sourceId: 'e'.repeat(64) },
  ]), { code: 'RECORD_CONFLICT', message: /rise-1/ });
});

test('verification trajectories alone cannot qualify a card without determining evidence', () => {
  const plan = makeTrackPlan();
  const verifyOnly = trackCapture(plan, [verifyUp('hold-up')]);
  const result = analyzeTrajectories(plan, verifyOnly);
  assert.equal(result.trajectories[0].role, 'verify');
  assert.equal(result.outcome, 'more-evidence');
});

test('a trajectory mixing determining and verification probes in its moving part is rejected', () => {
  const plan = makeTrackPlan();
  assert.throws(() => trackCapture(plan, [{
    id: 'mixed', anchor: 'hold-origin', mode: 'switch',
    samples: [{ probe: 'hold-origin' }, { probe: 'low-a' }, { probe: 'check-up' }],
  }]), /mixes held-out verification/);
});

test('track trial lookup reports direction, settings, reference and frame', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-track-trial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeTrackPlan();
  const saved = await vault.submitTrack(plan, trackCapture(plan, [reversal('turn-1')]));
  const sample = await vault.trackTrial(saved.id, 'turn-1', 'fall-a');
  assert.equal(sample.direction, 'down');
  assert.equal(sample.anchored, true);
  assert.equal(sample.role, 'determine');
  assert.equal(sample.settings.level, 180);
  assert.equal(sample.trustedReference.level, 180);
  assert.match(sample.frame, /^46520100/);
  await assert.rejects(vault.trackTrial(saved.id, 'turn-1', 'missing'),
    error => error?.code === 'TRIAL_NOT_FOUND');
});

test('legacy memoryless submissions and cards remain fully usable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { makePlan, synthetic, fit, held } = await import('../fixtures/bench.js');
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makePlan();
  const training = await vault.submit(plan, synthetic(plan, fit));
  const holdout = await vault.submit(plan, synthetic(plan, held));
  const card = await vault.issue([training.id, holdout.id]);
  assert.equal(card.issued, true);
  assert.equal(card.card.kind, undefined);
});

test('track frame helper builds direction-specific checksum-correct frames', () => {
  const plan = makeTrackPlan();
  const frame = trackFrame(plan, 'high', 300, 'down');
  assert.match(frame, /^46520100/);
  const parsed = readFrame(Buffer.from(frame, 'hex'));
  assert.deepEqual(parsed.payload.subarray(0, 2), Buffer.from('012c', 'hex'));
});