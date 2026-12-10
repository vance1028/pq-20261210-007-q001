import {
  bytesFromHex, check, digest, label, list, parse, readBounded, shape, sortIds, unique,
} from './rules.js';
import { planIdentity, PROBE_LIMIT } from './plan.js';
import { FRAME_MAX, HEADER_SIZE, readFrame } from './wire.js';

export const TRACK_BYTES = 512 * 1024;
export const TRAJECTORY_LIMIT = 32;
const TOP_KEYS = ['schema', 'device', 'build', 'plan', 'trajectories'];
const ORIGIN = 'unknown-origin';

export function stepDirection(fromLevel, toLevel) {
  if (toLevel === fromLevel) return 'flat';
  return toLevel > fromLevel ? 'up' : 'down';
}

function checkedSample(item, probes, plan, trajectoryId, position) {
  shape(item, ['probe', 'frame'], 'trajectory sample');
  const definition = probes.get(label(item.probe, 'trajectory probe'));
  check(definition, 'INVALID_TRACK', `trajectory ${trajectoryId} references unknown probe ${item.probe}`);
  const decoded = readFrame(bytesFromHex(item.frame, HEADER_SIZE + 4, FRAME_MAX, 'trajectory frame'));
  check(decoded.payload.length === plan.payloadBytes, 'INVALID_TRACK',
    `trajectory ${trajectoryId} sample ${item.probe} disagrees with the planned payload length`);
  check(decoded.seq === position + 1, 'WIRE_SEQUENCE',
    `trajectory ${trajectoryId} expected response sequence ${position + 1}, got ${decoded.seq}`);
  return { probe: item.probe, frame: item.frame, definition, payload: decoded.payload, seq: decoded.seq };
}

function classify(samples, anchored, trajectoryId) {
  const directions = [];
  const reversals = [];
  for (const [index, sample] of samples.entries()) {
    if (index === 0) {
      sample.direction = anchored ? 'anchor' : ORIGIN;
      sample.level = sample.definition.settings.level;
      continue;
    }
    const previous = samples[index - 1].definition.settings.level;
    const current = sample.definition.settings.level;
    const direction = stepDirection(previous, current);
    check(direction !== 'flat', 'INVALID_TRACK',
      `trajectory ${trajectoryId} reaches ${sample.probe} without a real level change`);
    sample.direction = direction;
    sample.level = current;
    directions.push(direction);
    const prior = directions.length > 1 ? directions[directions.length - 2] : null;
    if (prior && prior !== direction) {
      reversals.push({ at: sample.probe, from: prior, to: direction });
    }
  }
  return { directions: [...new Set(directions)].sort(), reversals };
}

function classifyRole(samples, anchored, trajectoryId) {
  if (!anchored) return 'partial';
  const moving = samples.slice(1);
  const roles = new Set(moving.map(sample => sample.definition.role === 'verify' ? 'verify' : 'determine'));
  check(roles.size <= 1, 'INVALID_TRACK',
    `trajectory ${trajectoryId} mixes held-out verification probes with determining probes`);
  return roles.has('verify') ? 'verify' : 'determine';
}

function checkedTrajectory(item, probes, plan) {
  shape(item, ['id', 'samples', 'anchor'], 'trajectory');
  label(item.id, 'trajectory ID');
  check(item.anchor === null || typeof item.anchor === 'string', 'INVALID_TRACK',
    `trajectory ${item.id} anchor must be a probe id or null`);
  const samples = list(item.samples, 1, PROBE_LIMIT, `trajectory ${item.id} samples`)
    .map((entry, index) => checkedSample(entry, probes, plan, item.id, index));
  unique(samples, sample => sample.probe, `trajectory ${item.id} probe`);
  const anchored = item.anchor !== null;
  if (anchored) {
    label(item.anchor, 'trajectory anchor');
    check(samples[0].probe === item.anchor, 'INVALID_TRACK',
      `trajectory ${item.id} must begin with its declared anchor ${item.anchor}`);
  }
  const role = classifyRole(samples, anchored, item.id);
  const { directions, reversals } = classify(samples, anchored, item.id);
  return {
    id: item.id,
    anchor: item.anchor,
    anchored,
    role,
    directions,
    reversal: reversals.length > 0,
    reversals,
    samples,
  };
}

function readIdentity(document, plan) {
  shape(document, TOP_KEYS, 'trajectory capture');
  check(document.schema === 1, 'INVALID_TRACK', 'only trajectory capture schema 1 is supported');
  label(document.device, 'device ID');
  digest(document.build, 'build identity');
  digest(document.plan, 'plan identity');
  check(document.plan === planIdentity(plan), 'PLAN_MISMATCH', 'trajectory capture belongs to another calibration plan');
  return { schema: 1, device: document.device, build: document.build, plan: document.plan };
}

export function validateTrack(document, plan) {
  const identity = readIdentity(document, plan);
  const probes = new Map(plan.probes.map(probe => [probe.id, probe]));
  const trajectories = list(document.trajectories, 1, TRAJECTORY_LIMIT, 'trajectories')
    .map(item => checkedTrajectory(item, probes, plan))
    .sort(sortIds);
  unique(trajectories, trajectory => trajectory.id, 'trajectory ID');
  const cost = trajectories.reduce((sum, trajectory) =>
    sum + trajectory.samples.reduce((part, sample) => part + sample.definition.cost, 0), 0);
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'trajectory capture used more probe cost than allowed by the plan');
  return { identity, trajectories, cost };
}

export async function readTrack(path, plan) {
  const data = parse(await readBounded(path, TRACK_BYTES, 'trajectory capture'), 'trajectory capture');
  return validateTrack(data, plan);
}

export function normalizedTrack(record) {
  return {
    ...record.identity,
    trajectories: record.trajectories.map(trajectory => ({
      id: trajectory.id,
      anchor: trajectory.anchor,
      samples: trajectory.samples.map(({ probe, frame }) => ({ probe, frame })),
    })),
  };
}

function sameFrames(left, right) {
  return left.length === right.length && left.every((frame, index) => frame === right[index]);
}

export function combineTracks(plan, records) {
  check(records.length > 0 && records.length <= 32, 'INVALID_TRACK', 'combine requires one to 32 captures');
  const identity = records[0].identity;
  const seen = new Map();
  for (const current of records) {
    check(current.identity.plan === identity.plan && current.identity.build === identity.build &&
      current.identity.device === identity.device, 'RECORD_CONFLICT',
      'combined trajectory captures must use the same plan, device and build');
    for (const trajectory of current.trajectories) {
      const previous = seen.get(trajectory.id);
      const frames = trajectory.samples.map(sample => sample.frame);
      if (!previous) {
        seen.set(trajectory.id, { ...trajectory, frames: new Set(frames), sources: new Set([current.sourceId]) });
        continue;
      }
      check(previous.anchor === trajectory.anchor &&
        previous.samples.every((sample, index) => sample.probe === trajectory.samples[index].probe),
        'RECORD_CONFLICT', `trajectory ${trajectory.id} changed shape between captures`);
      check(sameFrames([...previous.frames].sort(), frames.slice().sort()) ||
        trajectory.samples.every((sample, index) =>
          previous.samples[index].payload.equals(sample.payload)), 'RECORD_CONFLICT',
        `trajectory ${trajectory.id} has conflicting response frames`);
      frames.forEach(frame => previous.frames.add(frame));
      previous.sources.add(current.sourceId);
    }
  }
  const cost = [...seen.values()].reduce((sum, trajectory) =>
    sum + trajectory.samples.reduce((part, sample) => part + sample.definition.cost, 0), 0);
  check(cost <= plan.maxCost, 'OVER_BUDGET', 'unique trajectory cost exceeds the calibration budget');
  return {
    identity,
    cost,
    trajectories: [...seen.values()].sort(sortIds).map(trajectory => ({
      ...trajectory,
      frames: [...trajectory.frames].sort(),
      sources: [...trajectory.sources].filter(Boolean).sort(),
    })),
  };
}
