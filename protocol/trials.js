import {
  bytesFromHex, check, digest, index, label, list, parse, readBounded, shape, sortIds, unique,
} from './rules.js';
import { planIdentity, PROBE_LIMIT } from './plan.js';
import { FRAME_MAX, HEADER_SIZE, readFrame } from './wire.js';

export const RECORD_BYTES = 512 * 1024;
const keys = ['schema', 'device', 'build', 'plan', 'trials'];

function checkedTrial(item, probes, plan) {
  shape(item, ['id', 'frame'], 'trial');
  const setting = probes.get(label(item.id, 'trial ID'));
  check(setting, 'INVALID_TRIAL', `trial ${item.id} is not in the calibration plan`);
  const decoded = readFrame(bytesFromHex(item.frame, HEADER_SIZE + 4, FRAME_MAX, 'trial frame'));
  check(decoded.payload.length === plan.payloadBytes, 'INVALID_TRIAL',
    `trial ${item.id} disagrees with the planned payload length`);
  return { ...item, definition: setting, payload: decoded.payload, seq: decoded.seq };
}

function readIdentity(document, plan) {
  shape(document, keys, 'capture');
  check(document.schema === 1, 'INVALID_TRIAL', 'only capture schema 1 is supported');
  label(document.device, 'device ID');
  digest(document.build, 'build identity');
  digest(document.plan, 'plan identity');
  check(document.plan === planIdentity(plan), 'PLAN_MISMATCH', 'capture belongs to another calibration plan');
  return { schema: 1, device: document.device, build: document.build, plan: document.plan };
}

export function validateRecord(document, plan) {
  const identity = readIdentity(document, plan);
  const positions = new Map(plan.probes.map(probe => [probe.id, probe]));
  const trials = list(document.trials, 1, PROBE_LIMIT, 'capture trials')
    .map(item => checkedTrial(item, positions, plan));
  unique(trials, trial => trial.id, 'trial ID');
  unique(trials, trial => trial.seq, 'trial sequence');
  for (const [i, trial] of trials.entries()) {
    check(trial.seq === i + 1, 'WIRE_SEQUENCE',
      `expected response sequence ${i + 1}, got ${trial.seq} for ${trial.id}`);
  }
  const cost = trials.reduce((sum, trial) => sum + trial.definition.cost, 0);
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'capture used more probe cost than allowed by the plan');
  return { identity, trials, cost };
}

export async function readRecord(path, plan) {
  const data = parse(await readBounded(path, RECORD_BYTES, 'trial capture'), 'trial capture');
  return validateRecord(data, plan);
}

export function combineRecords(plan, records) {
  check(records.length > 0 && records.length <= 32, 'INVALID_TRIAL', 'combine requires one to 32 captures');
  const identity = records[0].identity;
  const seen = new Map();
  for (const current of records) {
    check(current.identity.plan === identity.plan && current.identity.build === identity.build &&
      current.identity.device === identity.device, 'RECORD_CONFLICT',
    'combined captures must use the same plan, device and build');
    for (const trial of current.trials) {
      const previous = seen.get(trial.id);
      check(!previous || previous.payload.equals(trial.payload), 'RECORD_CONFLICT',
        `trial ${trial.id} has conflicting response payloads`);
      if (!previous) seen.set(trial.id, { ...trial, frames: new Set([trial.frame]) });
      else previous.frames.add(trial.frame);
    }
  }
  const cost = [...seen.values()].reduce((sum, trial) => sum + trial.definition.cost, 0);
  index(cost, 1, 64000, 'combined cost');
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'unique probe cost exceeds the calibration budget');
  return {
    identity,
    cost,
    trials: [...seen.values()].sort(sortIds).map(trial => ({ ...trial, frames: [...trial.frames].sort() })),
  };
}
