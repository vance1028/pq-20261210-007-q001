import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planIdentity, validatePlan } from '../protocol/plan.js';
import { validateRecord } from '../protocol/trials.js';
import { validateTrack } from '../protocol/trajectory.js';
import { response } from '../protocol/wire.js';

const source = fileURLToPath(new URL('native/instrument.c', import.meta.url));

export function compileBench(directory) {
  return [1, 2].map(profile => {
    const binary = join(directory, 'source-' + profile);
    execFileSync('clang', ['-O2', '-std=c17', '-Wall', '-Wextra', '-Werror',
      `-DPROFILE=${profile}`, source, '-o', binary], { timeout: 10000 });
    return binary;
  });
}

export function candidate(id, offset, encoding, scaleNum = 1, scaleDen = 1, bias = 0) {
  return { id, offset, encoding, scaleNum, scaleDen, bias };
}

export function probe(id, role, cost, level, temperature, conductance, reference) {
  const settings = { level, temperature, conductance };
  return { id, role, cost, settings, reference: { ...settings, ...reference } };
}

export const fit = ['zero', 'rise'];
export const held = ['check-low', 'check-high'];

export function rawPlan(options = {}) {
  return {
    schema: 1,
    id: 'intake-register',
    payloadBytes: 12,
    maxCost: 14,
    minimum: { fit: 2, verify: 2 },
    fields: [
      { id: 'level', unit: 'mm', candidates: [
        candidate('a-level', 0, 'i16le'), candidate('a-reversed', 0, 'i16be'),
        candidate('b-level', 4, 'i16be'), candidate('temperature-alias', 0, 'i16le', 2, 1),
      ] },
      { id: 'temperature', unit: 'degc', candidates: [
        candidate('a-temperature', 2, 'i16be', 1, 10), candidate('a-reversed', 2, 'i16le', 1, 10),
        candidate('b-temperature', 0, 'i16le'), candidate('b-unsigned', 0, 'u16le'),
      ] },
      { id: 'conductance', unit: 'us', candidates: [
        candidate('a-conductance', 6, 'u16le', 1, 1, -100), candidate('a-unbiased', 6, 'u16le'),
        candidate('b-conductance', 8, 'u16be', 1, 2), candidate('b-reversed', 8, 'u16le', 1, 2),
      ] },
    ],
    probes: [
      probe('zero', 'fit', 1, 0, 0, 0),
      probe('rise', 'fit', 2, 279, -15, 131),
      probe('repeat-zero', 'offer', 1, 0, 0, 0),
      probe('negative', 'offer', 2, -302, -21, 749),
      probe('positive', 'offer', 4, 501, 37, 1200),
      probe('check-low', 'verify', 2, -55, -18, 312),
      probe('check-high', 'verify', 3, 621, 63, 912),
    ],
    ...options,
  };
}

export const makePlan = options => validatePlan(rawPlan(options));

export function record(plan, trials, { device = 'intake-02', build = 'a'.repeat(64) } = {}) {
  return {
    schema: 1,
    device,
    build,
    plan: planIdentity(plan),
    trials: trials.map(([id, payload], index) => ({ id, frame: response(index + 1, payload).toString('hex') })),
  };
}

export function synthetic(plan, trialIds, variant = 1, alternatives = {}, identity = {}) {
  const found = new Map(plan.probes.map(item => [item.id, item]));
  const trials = trialIds.map(id => [id, alternatives[id] ?? payloadFor(found.get(id).settings, variant)]);
  return validateRecord(record(plan, trials, identity), plan);
}

export function payloadFor({ level, temperature, conductance }, variant = 1) {
  const payload = Buffer.alloc(12);
  payload.set([0x13, 0x29], 4);
  payload.set([0x2c, 0x09], 10);
  if (variant === 1) {
    payload.writeInt16LE(level, 0);
    payload.writeInt16BE(temperature * 10, 2);
    payload.writeUInt16LE(conductance + 100, 6);
  } else {
    payload.writeInt16LE(temperature, 0);
    payload.writeInt16BE(level, 4);
    payload.writeUInt16BE(conductance * 2, 8);
  }
  return payload;
}

export function trackProbe(id, role, cost, level, temperature = 0, conductance = 0) {
  const settings = { level, temperature, conductance };
  return { id, role, cost, settings, reference: { level } };
}

export function trackRawPlan(options = {}) {
  return {
    schema: 1,
    id: 'intake-trajectory',
    payloadBytes: 12,
    maxCost: 64,
    minimum: { fit: 1, verify: 1 },
    fields: [
      { id: 'level', unit: 'mm', candidates: [
        candidate('le-rule', 0, 'i16le'),
        candidate('be-rule', 0, 'i16be'),
        candidate('offset-rule', 4, 'i16be'),
      ] },
    ],
    probes: [
      trackProbe('origin', 'fit', 1, 0),
      trackProbe('start-mark', 'fit', 1, 10),
      trackProbe('low-a', 'fit', 1, 60),
      trackProbe('low-b', 'fit', 1, 140),
      trackProbe('high', 'fit', 2, 300),
      trackProbe('fall-a', 'fit', 1, 180),
      trackProbe('fall-b', 'fit', 1, 90),
      trackProbe('hold-origin', 'verify', 1, 1),
      trackProbe('check-up', 'verify', 2, 210),
      trackProbe('check-down', 'verify', 2, 120),
    ],
    ...options,
  };
}

export const makeTrackPlan = options => validatePlan(trackRawPlan(options));

// mode: 'le' always little-endian; 'be' always big-endian;
// 'switch' keeps the anchor little-endian and mirrors the word after any reversal;
// 'unproven' models a partial capture whose arrival direction is not attributable:
// each word is emitted little-endian so the alternative endian reading stays open.
export function directionalPayload(level, { mode = 'switch', direction = 'anchor' } = {}) {
  const payload = Buffer.alloc(12);
  const bigEndian = mode === 'be' || (mode === 'switch' && direction === 'down');
  if (bigEndian) payload.writeInt16BE(level, 0);
  else payload.writeInt16LE(level, 0);
  return payload;
}

export function trackCapture(plan, trajectories, { device = 'intake-02', build = 'c'.repeat(64) } = {}) {
  const document = {
    schema: 1,
    device,
    build,
    plan: planIdentity(plan),
    trajectories: trajectories.map(trajectory => ({
      id: trajectory.id,
      anchor: trajectory.anchor ?? null,
      samples: trajectory.samples.map((sample, index) => {
        const probe = plan.probes.find(item => item.id === sample.probe);
        const direction = sample.direction ??
          (index === 0 ? (trajectory.anchor === undefined ? 'up' : 'anchor') :
            probe.settings.level > plan.probes.find(item => item.id === trajectory.samples[index - 1].probe)
              .settings.level ? 'up' : 'down');
        const payload = sample.payload ?? directionalPayload(probe.settings.level,
          { mode: sample.mode ?? trajectory.mode ?? 'switch', direction });
        return { probe: sample.probe, frame: response(index + 1, payload).toString('hex') };
      }),
    })),
  };
  return validateTrack(document, plan);
}

export function trackFrame(plan, probeId, level, direction, mode = 'switch') {
  return response(1, directionalPayload(level, { mode, direction })).toString('hex');
}
