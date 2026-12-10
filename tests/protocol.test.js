import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { acquireTrusted } from '../protocol/acquire.js';
import { PAYLOAD_MAX, readFrame, request, response, ResponseStream } from '../protocol/wire.js';
import { validatePlan, planIdentity } from '../protocol/plan.js';
import { combineRecords, validateRecord } from '../protocol/trials.js';
import { knownObservations } from '../protocol/coverage.js';
import { compileBench, fit, held, makePlan, payloadFor, probe, rawPlan, record, synthetic } from '../fixtures/bench.js';

test('request is stable little-endian, preserving signed physical settings', () => {
  const settings = { level: -255, temperature: -13, conductance: 500 };
  const bytes = request(259, settings);
  assert.equal(bytes.length, 22);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '46510100');
  assert.equal(bytes.readUInt16LE(4), 259);
  assert.equal(bytes.readInt32LE(6), -255);
  assert.equal(bytes.readInt32LE(10), -13);
  assert.equal(bytes.readInt32LE(14), 500);
  assert.notEqual(bytes.readUInt32LE(18), request(260, settings).readUInt32LE(18));
  assert.throws(() => request(65536, settings), /sequence must be/);
});

test('wire decoder is invariant under arbitrary two-part boundaries', () => {
  const a = response(1, Buffer.from('11223344', 'hex'));
  const b = response(2, Buffer.from('ffffffee55551133', 'hex'));
  const blob = Buffer.concat([a, b]);
  for (let offset = 0; offset <= blob.length; offset += 1) {
    const parser = new ResponseStream();
    const left = parser.push(blob.subarray(0, offset));
    const right = parser.push(blob.subarray(offset));
    parser.finish();
    const result = [...left, ...right];
    assert.deepEqual(result.map(item => item.seq), [1, 2]);
    assert.deepEqual(result.map(item => item.bytes), [a, b]);
    assert.equal(result[0].payload.toString('hex'), '11223344');
    assert.equal(result[1].payload.toString('hex'), 'ffffffee55551133');
  }
});

test('one-byte chunks produce complete frames and copied evidence does not change', () => {
  const first = response(1, Buffer.alloc(PAYLOAD_MAX, 0xff));
  const later = response(2, Buffer.alloc(PAYLOAD_MAX, 0x33));
  const parser = new ResponseStream();
  const frames = Array.from(Buffer.concat([first, later])).flatMap(byte => parser.push(Buffer.from([byte])));
  parser.finish();
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].payload, Buffer.alloc(PAYLOAD_MAX, 0xff));
  assert.deepEqual(frames[1].payload, Buffer.alloc(PAYLOAD_MAX, 0x33));
  assert.equal(frames[0].seq, 1);
  assert.equal(frames[1].seq, 2);
});

test('receipt errors distinguish invalid protocol, status, checksum, and truncation', () => {
  const payload = Buffer.from([1, 2, 3, 4]);
  const orig = response(4, payload);
  const wrong = Buffer.from(orig);
  wrong[1] = 0;
  assert.throws(() => readFrame(wrong), { code: 'WIRE_HEADER' });
  assert.throws(() => readFrame(response(4, payload, 7)), { code: 'WIRE_STATUS', message: /status 7/ });
  const wrongLength = Buffer.from(orig);
  wrongLength.writeUInt16LE(500, 6);
  assert.throws(() => readFrame(wrongLength), { code: 'WIRE_HEADER', message: /payload size 500/ });
  const tampered = Buffer.from(orig);
  tampered[10] ^= 1;
  assert.throws(() => readFrame(tampered), { code: 'WIRE_CHECKSUM', message: /response 4/ });
  assert.throws(() => readFrame(orig.subarray(0, -1)), { code: 'WIRE_TRUNCATED' });
});

test('a failed stream cannot opportunistically resume on a plausible magic string', () => {
  const a = response(1, Buffer.from('11223344', 'hex'));
  const b = response(2, Buffer.from('deadbeef', 'hex'));
  a[a.length - 1] ^= 2;
  const parser = new ResponseStream();
  assert.throws(() => parser.push(Buffer.concat([a, b])), { code: 'WIRE_CHECKSUM' });
  assert.throws(() => parser.push(b), { code: 'WIRE_STREAM' });
  const incomplete = new ResponseStream();
  assert.deepEqual(incomplete.push(b.subarray(0, -1)), []);
  assert.throws(() => incomplete.finish(), { code: 'WIRE_TRUNCATED' });
  assert.throws(() => incomplete.push(b.subarray(-1)), { code: 'WIRE_STREAM' });
});

test('plan fingerprint ignores ordering but binds the public reference and role', () => {
  const a = makePlan();
  const raw = rawPlan();
  raw.fields.reverse();
  raw.probes.reverse();
  raw.fields[0].candidates.reverse();
  assert.equal(planIdentity(validatePlan(raw)), planIdentity(a));
  const heldVariant = rawPlan();
  heldVariant.probes.find(p => p.id === 'check-high').reference.level -= 1;
  assert.notEqual(planIdentity(validatePlan(heldVariant)), planIdentity(a));
  const costVariant = rawPlan();
  costVariant.probes.find(p => p.id === 'rise').cost += 1;
  assert.notEqual(planIdentity(validatePlan(costVariant)), planIdentity(a));
});

test('plan disallows spans outside the evidence payload and duplicate candidate semantics', () => {
  const brokenSpan = rawPlan();
  brokenSpan.fields[0].candidates[0].offset = 11;
  assert.throws(() => validatePlan(brokenSpan), /candidate offset/);
  const duplicate = rawPlan();
  const first = duplicate.fields[0].candidates[0];
  duplicate.fields[0].candidates.push({ ...first, id: 'second-id' });
  assert.throws(() => validatePlan(duplicate), /duplicate level candidate geometry/);
  const exotic = rawPlan();
  exotic.fields[0].candidates[0].encoding = '__proto__';
  assert.throws(() => validatePlan(exotic), /unsupported encoding/);
  const missing = rawPlan();
  delete missing.probes[0].reference.level;
  assert.throws(() => validatePlan(missing), /missing fields \[level\]/);
});

test('verification cannot reuse a fitted setting under a fresh name', () => {
  const invalid = rawPlan();
  invalid.probes.push(probe('held-zero', 'verify', 1, 0, 0, 0));
  assert.throws(() => validatePlan(invalid), /held-zero is also used for fitting/);
  const duplicate = rawPlan();
  const first = duplicate.probes.find(item => item.id === 'check-low');
  duplicate.probes.push({ ...first, id: 'held-again' });
  assert.throws(() => validatePlan(duplicate), /duplicate independent verification setting/);
  const fitsDisagree = rawPlan();
  fitsDisagree.probes.find(item => item.id === 'repeat-zero').reference.level = 1;
  assert.throws(() => validatePlan(fitsDisagree), /conflicting references/);
  const valid = makePlan();
  const trials = synthetic(valid, ['zero', 'repeat-zero']);
  assert.deepEqual([...knownObservations(trials.trials, 'level', 'fit').keys()], ['0/0/0']);
});

test('consecutive sequence checks reject relabeled, missing, and repeated trials', () => {
  const plan = makePlan();
  const data = record(plan, [['zero', Buffer.alloc(12)], ['rise', Buffer.alloc(12)]]);
  const backwards = { ...data, trials: data.trials.slice().reverse() };
  assert.throws(() => validateRecord(backwards, plan), { code: 'WIRE_SEQUENCE', message: /expected response sequence 1/ });
  const repeated = { ...data, trials: [data.trials[0], { ...data.trials[1], id: 'zero' }] };
  assert.throws(() => validateRecord(repeated, plan), /duplicate trial ID/);
  const unknown = { ...data, trials: [{ ...data.trials[0], id: 'not-planned' }] };
  assert.throws(() => validateRecord(unknown, plan), /not in the calibration plan/);
  const bad = { ...data, plan: 'b'.repeat(64) };
  assert.throws(() => validateRecord(bad, plan), { code: 'PLAN_MISMATCH' });
});

test('duplicate probe of separate runs counts once, preserving each wire witness', () => {
  const plan = makePlan();
  const first = synthetic(plan, ['zero', 'rise']);
  const second = synthetic(plan, ['rise', 'check-low']);
  const joined = combineRecords(plan, [first, second]);
  assert.equal(joined.cost, 5);
  assert.deepEqual(joined.trials.map(item => item.id), ['check-low', 'rise', 'zero']);
  assert.equal(joined.trials[1].frames.length, 2);
  assert.equal(joined.trials[0].frames.length, 1);
  assert.deepEqual(joined.trials[1].payload, first.trials[1].payload);
});

test('overlapping receives cannot silently replace a different value or instrument', () => {
  const plan = makePlan();
  const first = synthetic(plan, ['zero', 'rise']);
  const conflict = Buffer.from(first.trials[1].payload);
  conflict[2] ^= 1;
  const second = synthetic(plan, ['rise', 'check-low'], 1, { rise: conflict });
  assert.throws(() => combineRecords(plan, [first, second]), { code: 'RECORD_CONFLICT', message: /rise/ });
  const different = synthetic(plan, ['check-low'], 1, {}, { build: 'b'.repeat(64) });
  assert.throws(() => combineRecords(plan, [first, different]), { code: 'RECORD_CONFLICT', message: /device and build/ });
  const cheap = makePlan({ maxCost: 6 });
  const fitOnly = synthetic(cheap, fit);
  const heldOnly = synthetic(cheap, held);
  assert.throws(() => combineRecords(cheap, [fitOnly, heldOnly]), { code: 'OVER_BUDGET' });
});

test('trusted child produces native frames for two real builds and refuses out-of-range requests', async t => {
  const directory = await mkdtemp(tmpdir() + '/flowglass-protocol-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [a, b] = compileBench(directory);
  const plan = makePlan();
  const [first, second] = await Promise.all([
    acquireTrusted(a, 'intake-02', plan, ['rise', 'check-low']),
    acquireTrusted(b, 'intake-02', plan, ['rise', 'check-low']),
  ]);
  assert.notEqual(first.document.build, second.document.build);
  const dataA = validateRecord(first.document, plan);
  const dataB = validateRecord(second.document, plan);
  assert.deepEqual(dataA.trials[0].payload, payloadFor({ level: 279, temperature: -15, conductance: 131 }));
  assert.notDeepEqual(dataB.trials[0].payload, dataA.trials[0].payload);
  assert.equal(dataB.trials[1].seq, 2);
  const bad = rawPlan();
  bad.probes.push(probe('outside', 'offer', 1, 3000, 10, 100));
  await assert.rejects(acquireTrusted(a, 'intake-02', validatePlan(bad), ['outside']), {
    code: 'ACQUISITION_EXIT', message: /synthetic bench range/,
  });
});
