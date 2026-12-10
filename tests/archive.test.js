import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, verifyTransfer } from '../evidence/transfer.js';
import { compareCards, translate, translateFrame } from '../lab/cards.js';
import { analyze } from '../inference/solve.js';
import { fingerprint, json, sha } from '../protocol/rules.js';
import { fit, held, makePlan, synthetic } from '../fixtures/bench.js';

async function lab(t) {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'archive');
  const vault = new EvidenceArchive(path);
  const plan = makePlan();
  async function submit(ids, variant = 1, identity = {}) {
    return vault.submit(plan, synthetic(plan, ids, variant, {}, identity));
  }
  return { root, path, vault, plan, submit };
}

test('immutable submission has one identity under simultaneous writers', async t => {
  const { path, vault, plan, submit } = await lab(t);
  const other = new EvidenceArchive(path);
  const first = submit(['zero']);
  const second = other.submit(plan, synthetic(plan, ['zero']));
  const both = await Promise.all([first, second]);
  assert.equal(both[0].id, both[1].id);
  assert.deepEqual(both.map(result => result.reused).sort(), [false, true]);
  assert.deepEqual(await readdir(join(path, 'capture')), [both[0].id + '.json']);
  assert.equal((await vault.list()).length, 1);
  assert.deepEqual((await vault.list({ device: 'elsewhere' })), []);
  assert.equal((await vault.list({ plan: both[0].plan }))[0].id, both[0].id);
});

test('recovery ignores unlinked partial files and preserves source identity and budget', async t => {
  const { path, vault, submit } = await lab(t);
  const first = await submit(['zero']);
  const partial = join(path, 'capture', '.partial-killed-writer');
  await writeFile(partial, '{"schema":1');
  assert.equal((await vault.list()).length, 1);
  const trials = await vault.trial(first.id, 'zero');
  assert.equal(trials.sequence, 1);
  assert.equal(trials.trustedReference.level, 0);
  assert.equal(trials.role, 'fit');
  assert.equal(trials.payload, '000000001329640000002c09');
  await assert.rejects(vault.trial(first.id, 'rise'), { code: 'TRIAL_NOT_FOUND' });
  const second = await submit(['rise']);
  assert.equal((await vault.loadTogether([first.id, second.id, first.id])).record.cost, 3);
  assert.equal((await vault.list()).length, 2);
  assert.equal(await readFile(partial, 'utf8'), '{"schema":1');
});

test('issuing after calibration requires independent sources and fixes witnesses', async t => {
  const { vault, submit } = await lab(t);
  const training = await submit(fit);
  const heldBack = await submit(held);
  assert.equal((await vault.issue([training.id])).issued, false);
  assert.equal((await vault.issue([training.id])).outcome, 'more-evidence');
  assert.equal((await vault.issue([heldBack.id])).outcome, 'ambiguous');
  const approved = await vault.issue([heldBack.id, training.id]);
  assert.equal(approved.issued, true);
  assert.deepEqual(approved.card.materials, [heldBack.id, training.id].sort());
  assert.equal(approved.card.trials.filter(item => item.role === 'verify').length, 2);
  assert.ok(approved.card.trials.every(item => /^[0-9a-f]{64}$/.test(item.witness)));
  const again = await vault.issue([training.id, heldBack.id, training.id]);
  assert.equal(again.saved, approved.saved);
  assert.equal(again.reused, true);
  const { plan, card } = await vault.useCard(approved.saved);
  assert.equal(card.id, approved.card.id);
  const observation = await vault.trial(heldBack.id, 'check-high');
  const decoded = translateFrame(plan, card, observation.frame, observation.build);
  assert.equal(decoded.sequence, 2);
  assert.equal(decoded.values.find(item => item.field === 'temperature').numerator, '63');
  assert.throws(() => translateFrame(plan, card, observation.frame, 'b'.repeat(64)), { code: 'CARD_MISMATCH' });
});

test('evidence corruption, missing inputs and counterfeit cards cannot validate as a known result', async t => {
  const { vault, path, submit } = await lab(t);
  const receipt = await submit([...fit, ...held]);
  const approval = await vault.issue([receipt.id]);
  const capturePath = join(path, 'capture', receipt.id + '.json');
  const bytes = await readFile(capturePath);
  await writeFile(capturePath, Buffer.concat([bytes, Buffer.from(' ')]));
  await assert.rejects(vault.load(receipt.id), { code: 'ARCHIVE_INTEGRITY' });
  await assert.rejects(vault.useCard(approval.saved), { code: 'ARCHIVE_INTEGRITY' });
  await writeFile(capturePath, bytes);
  const { card } = await vault.useCard(approval.saved);
  const body = { ...card, fields: card.fields.slice(1) };
  delete body.id;
  const forged = json({ ...body, id: fingerprint(body) });
  const id = sha(forged);
  await writeFile(join(path, 'card', id + '.json'), forged);
  await assert.rejects(vault.useCard(id), { code: 'CARD_MISMATCH' });
  await unlink(capturePath);
  await assert.rejects(vault.useCard(approval.saved), { code: 'MATERIAL_NOT_FOUND' });
});

test('cards identify geometrical and arithmetic changes without cross-decoding raw values', async t => {
  const { vault, submit } = await lab(t);
  const training = await submit([...fit, ...held]);
  const replacement = await submit([...fit, ...held], 2, { build: 'b'.repeat(64) });
  const a = await vault.issue([training.id]);
  const b = await vault.issue([replacement.id]);
  const judged = compareCards(a.card, b.card);
  assert.equal(judged.changedBuild, true);
  assert.equal(judged.readerCompatible, false);
  assert.deepEqual(judged.fields.map(row => row.kind), ['reader-change', 'reader-change', 'reader-change']);
  const oldExample = await vault.trial(training.id, 'check-low');
  const newExample = await vault.trial(replacement.id, 'check-low');
  assert.notEqual(oldExample.payload, newExample.payload);
  const original = translate((await vault.useCard(a.saved)).plan, a.card, oldExample.payload);
  const modern = translate((await vault.useCard(b.saved)).plan, b.card, newExample.payload);
  assert.deepEqual(original.values.map(value => value.numerator), modern.values.map(value => value.numerator));
  assert.notDeepEqual(original.values.map(value => value.raw), modern.values.map(value => value.raw));
  assert.equal(compareCards(a.card, a.card).readerCompatible, true);
  assert.throws(() => compareCards(a.card, { ...b.card, device: 'unrelated' }), { code: 'CARD_MISMATCH' });
});

test('portable evidence independently rebuilds identical source IDs, card and values', async t => {
  const { root, vault, submit } = await lab(t);
  const a = await submit(fit);
  const b = await submit(held);
  const approval = await vault.issue([a.id, b.id]);
  const bundle = await exportTransfer(vault, approval.saved);
  assert.equal(bundle.cardFile, approval.saved);
  assert.equal(verifyTransfer(bundle).card.id, approval.card.id);
  const remote = new EvidenceArchive(join(root, 'remote'));
  assert.equal((await remote.list()).length, 0);
  const first = await importTransfer(remote, bundle);
  assert.equal(first.newCaptures, 2);
  assert.equal(first.reusedCard, false);
  const second = await importTransfer(remote, bundle);
  assert.equal(second.newCaptures, 0);
  assert.equal(second.reusedCard, true);
  assert.equal(first.card, second.card);
  assert.deepEqual((await remote.loadTogether([b.id, a.id])).materials, [a.id, b.id].sort());
  const remoteRun = await remote.loadTogether([a.id, b.id]);
  assert.equal(analyze(remoteRun.plan, remoteRun.record).outcome, 'qualified');
});

test('matching package checksum is insufficient to justify substituted or omitted source material', async t => {
  const { root, vault, submit } = await lab(t);
  const train = await submit(fit);
  const validation = await submit(held);
  const approval = await vault.issue([train.id, validation.id]);
  const packet = await exportTransfer(vault, approval.saved);
  const sink = new EvidenceArchive(join(root, 'empty'));
  function resign(value) {
    const { proof, ...data } = value;
    return { ...data, proof: fingerprint(data) };
  }
  const without = resign({ ...packet, sources: [packet.sources[0]] });
  await assert.rejects(importTransfer(sink, without), { code: 'TRANSFER_INTEGRITY', message: /card inventory/ });
  const source = structuredClone(packet);
  source.sources[0].bundle.record.build = 'e'.repeat(64);
  await assert.rejects(importTransfer(sink, resign(source)), { code: 'TRANSFER_INTEGRITY', message: /different bytes/ });
  const forged = structuredClone(packet);
  forged.card.fields[0].candidate.bias += 100;
  forged.cardFile = fingerprint(forged.card);
  await assert.rejects(importTransfer(sink, resign(forged)), { code: 'CARD_MISMATCH' });
  assert.equal((await sink.list()).length, 0);
});
