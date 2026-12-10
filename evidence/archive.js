import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CARD_LIMIT, certify, cardMaterials, verifyCard } from '../lab/cards.js';
import {
  TRACK_CARD_LIMIT, certifyTrajectory, trackCardMaterials, verifyTrackCard,
} from '../lab/track-cards.js';
import { validatePlan, planIdentity, PLAN_BYTES } from '../protocol/plan.js';
import { combineRecords, validateRecord, RECORD_BYTES } from '../protocol/trials.js';
import {
  combineTracks, normalizedTrack, TRACK_BYTES, validateTrack,
} from '../protocol/trajectory.js';
import {
  check, digest, fingerprint, json, parse, readBounded, sha, shape,
} from '../protocol/rules.js';

const BUNDLE_LIMIT = RECORD_BYTES + PLAN_BYTES + 32 * 1024;
const TRACK_BUNDLE_LIMIT = TRACK_BYTES + PLAN_BYTES + 32 * 1024;
const DIR_LIMIT = 20000;

function normalizedRecord(record) {
  return { ...record.identity, trials: record.trials.map(({ id, frame }) => ({ id, frame })) };
}

async function syncParent(path) {
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function checkedRead(path, limit, context) {
  try {
    return await readBounded(path, limit, context);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ensureDirectory(path) {
  const created = await mkdir(path, { recursive: true });
  if (!created) return;
  let parent = dirname(path);
  const firstParent = dirname(created);
  while (true) {
    await syncParent(parent);
    if (parent === firstParent) break;
    parent = dirname(parent);
  }
}

async function writeObject(path, bytes) {
  const directory = dirname(path);
  await ensureDirectory(directory);
  const staged = join(directory, '.partial-' + randomUUID());
  const handle = await open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    let created = true;
    try {
      await link(staged, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      created = false;
    }
    await syncParent(directory);
    if (!created) {
      const existing = await checkedRead(path, bytes.length, 'archived object');
      check(existing?.equals(bytes), 'ARCHIVE_INTEGRITY', 'same identity has different archived content');
    }
    return created;
  } finally {
    await unlink(staged);
  }
}

async function verifiedRead(directory, id, limit, kind) {
  digest(id, `${kind} identity`);
  const material = await checkedRead(join(directory, id + '.json'), limit, kind);
  check(material, 'MATERIAL_NOT_FOUND', `${kind} ${id} is missing`);
  check(sha(material) === id, 'ARCHIVE_INTEGRITY', `${kind} ${id} changed on disk`);
  const document = parse(material, kind);
  check(json(document).equals(material), 'ARCHIVE_INTEGRITY', `${kind} ${id} is not in archive format`);
  return document;
}

function auditBundle(document) {
  shape(document, ['schema', 'plan', 'record'], 'evidence bundle');
  check(document.schema === 1, 'ARCHIVE_INTEGRITY', 'unsupported archival schema');
  const plan = validatePlan(document.plan);
  const record = validateRecord(document.record, plan);
  return { plan, record };
}

function auditTrackBundle(document) {
  shape(document, ['schema', 'plan', 'track'], 'trajectory evidence bundle');
  check(document.schema === 1, 'ARCHIVE_INTEGRITY', 'unsupported trajectory archival schema');
  const plan = validatePlan(document.plan);
  const record = validateTrack(document.track, plan);
  return { plan, record };
}

function trackEntry(id, plan, record) {
  return {
    id,
    device: record.identity.device,
    build: record.identity.build,
    plan: planIdentity(plan),
    trajectories: record.trajectories.map(trajectory => trajectory.id),
    cost: record.cost,
  };
}

function entry(id, plan, record) {
  return {
    id,
    device: record.identity.device,
    build: record.identity.build,
    plan: planIdentity(plan),
    trials: record.trials.map(trial => trial.id),
    cost: record.cost,
  };
}

export class EvidenceArchive {
  #directory;

  constructor(path) {
    this.#directory = resolve(path);
  }

  get #bundles() {
    return join(this.#directory, 'capture');
  }

  get #trackBundles() {
    return join(this.#directory, 'trajectory');
  }

  get #cards() {
    return join(this.#directory, 'card');
  }

  get #trackCards() {
    return join(this.#directory, 'track-card');
  }

  async submit(plan, record) {
    const data = { schema: 1, plan, record: normalizedRecord(record) };
    auditBundle(data);
    const bytes = json(data);
    check(bytes.length <= BUNDLE_LIMIT, 'INPUT_LIMIT', 'archive bundle is too large');
    const id = sha(bytes);
    const created = await writeObject(join(this.#bundles, id + '.json'), bytes);
    return { ...entry(id, plan, record), reused: !created };
  }

  async load(id) {
    return auditBundle(await verifiedRead(this.#bundles, id, BUNDLE_LIMIT, 'capture'));
  }

  async exportCapture(id) {
    const data = await verifiedRead(this.#bundles, id, BUNDLE_LIMIT, 'capture');
    auditBundle(data);
    return data;
  }

  async loadTogether(ids) {
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= 32, 'ARGUMENTS',
      'provide one to 32 captured evidence identities');
    const materials = [...new Set(ids)].sort();
    const inputs = [];
    for (const id of materials) inputs.push(await this.load(id));
    const { plan } = inputs[0];
    const record = combineRecords(plan, inputs.map(item => item.record));
    return { plan, record, materials };
  }

  async list({ device, plan } = {}) {
    let entries;
    try {
      entries = await readdir(this.#bundles, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    check(entries.length <= DIR_LIMIT, 'INPUT_LIMIT', 'archive capture directory exceeds the listing limit');
    const result = [];
    for (const file of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (file.name.startsWith('.partial-')) continue;
      check(file.isFile() && /^[0-9a-f]{64}\.json$/.test(file.name), 'ARCHIVE_INTEGRITY',
        `unexpected capture entry ${file.name}`);
      const id = file.name.slice(0, -5);
      const capture = await this.load(id);
      if (device && capture.record.identity.device !== device) continue;
      if (plan && capture.record.identity.plan !== plan) continue;
      result.push(entry(id, capture.plan, capture.record));
    }
    return result;
  }

  async issue(ids) {
    const { plan, record, materials } = await this.loadTogether(ids);
    const result = certify(plan, record, materials);
    if (!result.issued) return result;
    const data = json(result.card);
    check(data.length <= CARD_LIMIT, 'INPUT_LIMIT', 'card unexpectedly exceeds the storage limit');
    const saved = sha(data);
    const created = await writeObject(join(this.#cards, saved + '.json'), data);
    return { ...result, saved, reused: !created };
  }

  async useCard(id) {
    const material = await verifiedRead(this.#cards, id, CARD_LIMIT, 'reading card');
    const { plan, record, materials } = await this.loadTogether(cardMaterials(material));
    return { plan, card: verifyCard(material, certify(plan, record, materials)) };
  }

  async submitTrack(plan, record) {
    const data = { schema: 1, plan, track: normalizedTrack(record) };
    auditTrackBundle(data);
    const bytes = json(data);
    check(bytes.length <= TRACK_BUNDLE_LIMIT, 'INPUT_LIMIT', 'trajectory bundle is too large');
    const id = sha(bytes);
    const created = await writeObject(join(this.#trackBundles, id + '.json'), bytes);
    return { ...trackEntry(id, plan, record), reused: !created };
  }

  async loadTrack(id) {
    return auditTrackBundle(await verifiedRead(this.#trackBundles, id, TRACK_BUNDLE_LIMIT, 'trajectory capture'));
  }

  async loadTracks(ids) {
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= 32, 'ARGUMENTS',
      'provide one to 32 trajectory capture identities');
    const materials = [...new Set(ids)].sort();
    const inputs = [];
    for (const id of materials) inputs.push(await this.loadTrack(id));
    const { plan } = inputs[0];
    const record = combineTracks(plan, inputs
      .map((item, index) => ({ ...item.record, sourceId: materials[index] })));
    return { plan, record, materials };
  }

  async issueTrack(ids) {
    const { plan, record, materials } = await this.loadTracks(ids);
    const result = certifyTrajectory(plan, record, materials);
    if (!result.issued) return result;
    const data = json(result.card);
    check(data.length <= TRACK_CARD_LIMIT, 'INPUT_LIMIT', 'trajectory card exceeds the storage limit');
    const saved = sha(data);
    const created = await writeObject(join(this.#trackCards, saved + '.json'), data);
    return { ...result, saved, reused: !created };
  }

  async useTrackCard(id) {
    const material = await verifiedRead(this.#trackCards, id, TRACK_CARD_LIMIT, 'trajectory reading card');
    const { plan, record, materials } = await this.loadTracks(trackCardMaterials(material));
    return { plan, card: verifyTrackCard(material, certifyTrajectory(plan, record, materials)) };
  }

  async trackTrial(id, trajectoryName, probeName) {
    const { record } = await this.loadTrack(id);
    const trajectory = record.trajectories.find(item => item.id === trajectoryName);
    check(trajectory, 'TRIAL_NOT_FOUND', `capture ${id} has no trajectory ${trajectoryName}`);
    const sample = trajectory.samples.find(item => item.probe === probeName);
    check(sample, 'TRIAL_NOT_FOUND',
      `trajectory ${trajectoryName} has no sample ${probeName}`);
    return {
      capture: id,
      ...record.identity,
      trajectory: trajectory.id,
      anchored: trajectory.anchored,
      role: trajectory.role,
      probe: sample.probe,
      direction: sample.direction,
      sequence: sample.seq,
      settings: sample.definition.settings,
      trustedReference: sample.definition.reference,
      payload: sample.payload.toString('hex'),
      frame: sample.frame,
    };
  }

  async trial(id, trialName) {
    const { record } = await this.load(id);
    const trial = record.trials.find(item => item.id === trialName);
    check(trial, 'TRIAL_NOT_FOUND', `capture ${id} has no trial ${trialName}`);
    return {
      capture: id,
      ...record.identity,
      trial: trial.id,
      sequence: trial.seq,
      role: trial.definition.role,
      settings: trial.definition.settings,
      trustedReference: trial.definition.reference,
      payload: trial.payload.toString('hex'),
      frame: trial.frame,
      witness: fingerprint({ id: trial.id, frame: trial.frame }),
    };
  }
}
