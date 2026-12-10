import { agrees, rawValue } from './encoding.js';
import { fingerprint } from '../protocol/rules.js';

const MOVING_STATES = ['up', 'down'];
const ORIGIN = 'unknown-origin';

function stateAgreement(field, trajectory) {
  const states = new Map();
  for (const sample of trajectory.samples) {
    const reference = sample.definition.reference[field.id];
    if (reference === null) continue;
    const group = states.get(sample.direction) ?? [];
    group.push(sample);
    states.set(sample.direction, group);
  }
  const result = {};
  for (const [state, samples] of states) {
    result[state] = field.candidates
      .filter(candidate => samples.every(sample => agrees(rawValue(sample.payload, candidate), candidate,
        sample.definition.reference[field.id])))
      .map(candidate => candidate.id)
      .sort();
  }
  return result;
}

function intersect(left, right) {
  const other = new Set(right);
  return left.filter(id => other.has(id));
}

function memberSummary(sets, state) {
  const agreeing = sets.filter(entry => Object.hasOwn(entry.agree, state));
  if (!agreeing.length) return { observed: false, surviving: [], determined: null };
  let surviving = agreeing[0].agree[state];
  for (const entry of agreeing.slice(1)) surviving = intersect(surviving, entry.agree[state]);
  return {
    observed: true,
    surviving,
    determined: surviving.length === 1 ? surviving[0] : null,
    trajectories: agreeing.map(entry => entry.trajectory),
  };
}

function verifyCoverage(record, state, candidateId) {
  return record.trajectories
    .filter(trajectory => trajectory.role === 'verify' && trajectory.anchored)
    .filter(trajectory => trajectory.samples.some(sample => sample.direction === state))
    .filter(trajectory => record.agree.some(entry =>
      entry.trajectory === trajectory.id && entry.agree[state]?.includes(candidateId)))
    .map(trajectory => trajectory.id)
    .sort();
}

function survivingIn(trajectory, fieldId, state) {
  const agreement = trajectory._fieldAgree?.get(fieldId);
  if (!agreement || !Object.hasOwn(agreement, state)) return null;
  return agreement[state];
}

function contradictionFor(fieldId, determination, partials) {
  const contradictions = [];
  if (!determination) return contradictions;
  for (const [state, candidateId] of Object.entries(determination)) {
    if (candidateId === null) continue;
    for (const trajectory of partials) {
      const surviving = survivingIn(trajectory, fieldId, state);
      if (surviving !== null && !surviving.includes(candidateId)) {
        contradictions.push({
          trajectory: trajectory.id, state, determined: candidateId, surviving,
          reason: 'partial-trajectory-excludes-determined-reading',
        });
      }
    }
  }
  // An unproven origin sample that cannot carry the anchored anchor reading
  // forbids silently importing the anchored state into the partial capture.
  const anchorCandidate = determination.anchor;
  if (anchorCandidate) {
    for (const trajectory of partials) {
      const surviving = survivingIn(trajectory, fieldId, ORIGIN);
      if (surviving !== null && !surviving.includes(anchorCandidate)) {
        contradictions.push({
          trajectory: trajectory.id, state: 'origin', determined: anchorCandidate, surviving,
          reason: 'unproven-origin-cannot-inherit-anchored-reading',
        });
      }
    }
  }
  return contradictions;
}

function reversalSupport(record, fieldId) {
  const supported = [];
  for (const trajectory of record.trajectories.filter(item => item.reversal)) {
    for (const reversal of trajectory.reversals) {
      const agreement = trajectory._fieldAgree?.get(fieldId);
      const fromOk = agreement?.[reversal.from]?.length > 0;
      const toOk = agreement?.[reversal.to]?.length > 0;
      supported.push({
        trajectory: trajectory.id, at: reversal.at, from: reversal.from, to: reversal.to,
        supported: Boolean(fromOk && toOk),
      });
    }
  }
  return supported;
}

export function analyzeTrajectories(plan, record) {
  const indexed = record.trajectories.map(trajectory => ({
    ...trajectory,
    _fieldAgree: new Map(plan.fields.map(field =>
      [field.id, stateAgreement(field, trajectory)])),
  }));
  const agree = indexed.flatMap(trajectory =>
    plan.fields.map(field => ({
      trajectory: trajectory.id,
      field: field.id,
      agree: trajectory._fieldAgree.get(field.id),
    })));
  const enriched = { ...record, trajectories: indexed, agree };
  const anchored = indexed.filter(trajectory => trajectory.anchored);
  const partials = indexed.filter(trajectory => !trajectory.anchored);
  const anchoredAgree = agree.filter(entry =>
    anchored.some(trajectory => trajectory.id === entry.trajectory));
  const determineIds = anchored.filter(trajectory => trajectory.role === 'determine').map(item => item.id);

  const fields = plan.fields.map(field => {
    const anchoredView = anchored.length ? {
      anchor: memberSummary(anchoredAgree.filter(entry => entry.field === field.id), 'anchor'),
      up: memberSummary(anchoredAgree.filter(entry => entry.field === field.id), 'up'),
      down: memberSummary(anchoredAgree.filter(entry => entry.field === field.id), 'down'),
    } : null;
    const partial = partials.map(trajectory => {
      const agreement = trajectory._fieldAgree.get(field.id);
      const view = { trajectory: trajectory.id };
      for (const state of [ORIGIN, ...MOVING_STATES]) {
        if (Object.hasOwn(agreement, state)) view[state === ORIGIN ? 'origin' : state] = agreement[state];
      }
      return view;
    });
    let determination = null;
    let stateSwitch = false;
    if (anchoredView) {
      determination = {};
      for (const [state, summary] of Object.entries(anchoredView)) {
        determination[state] = summary.determined;
      }
      const up = anchoredView.up.determined;
      const down = anchoredView.down.determined;
      stateSwitch = Boolean(up && down && up !== down);
    }
    const contradictions = anchoredView
      ? Object.entries(anchoredView)
        .filter(([, summary]) => summary.observed && summary.surviving.length === 0)
        .map(([state]) => ({ state, surviving: [], reason: 'no-reading-survives-anchored-evidence' }))
      : [];
    contradictions.push(...contradictionFor(field.id, determination, partials));
    const verified = { anchor: [], up: [], down: [] };
    if (determination) {
      for (const state of ['anchor', ...MOVING_STATES]) {
        const candidateId = determination[state];
        if (candidateId) verified[state] = verifyCoverage(enriched, state, candidateId);
      }
    }
    return {
      field: field.id,
      unit: field.unit,
      anchored: anchoredView,
      partial,
      determination,
      stateSwitch,
      contradictions,
      verified,
      reversalSupport: reversalSupport(enriched, field.id),
      determiningTrajectories: determineIds,
    };
  });

  const contradicted = fields.filter(field => field.contradictions.length);
  const unanchored = anchored.length === 0;
  const determineTrajectories = anchored.filter(trajectory => trajectory.role === 'determine');
  const withoutDetermination = determineTrajectories.length === 0;
  const ambiguousStates = fields.flatMap(field =>
    !field.anchored ? [] : Object.entries(field.anchored)
      .filter(([, summary]) => summary.observed && summary.surviving.length > 1)
      .map(([state]) => ({ field: field.field, state, surviving: field.anchored[state].surviving })));
  const unobservedDetermining = fields.flatMap(field => {
    if (!field.anchored) return [];
    return MOVING_STATES
      .filter(state => field.anchored[state].observed && field.anchored[state].determined === null)
      .map(state => ({ field: field.field, state }));
  });
  const verificationGaps = fields.flatMap(field => {
    if (!field.determination) return [];
    return MOVING_STATES
      .filter(state => {
        const used = field.anchored[state].observed &&
          field.determiningTrajectories.some(id =>
            enriched.trajectories.find(trajectory => trajectory.id === id)?.samples
              .some(sample => sample.direction === state));
        return used && field.verified[state].length === 0;
      })
      .map(state => ({ field: field.field, state }));
  });
  const anchorGap = fields.some(field => field.anchored && field.anchored.anchor.observed &&
    field.determination.anchor && field.verified.anchor.length === 0);

  let outcome;
  if (contradicted.length) outcome = 'contradicted';
  else if (unanchored) outcome = 'unanchored';
  else if (withoutDetermination) outcome = 'more-evidence';
  else if (ambiguousStates.length || unobservedDetermining.length) outcome = 'ambiguous';
  else if (verificationGaps.length || anchorGap) outcome = 'verification-incomplete';
  else outcome = 'qualified';

  return {
    outcome,
    identity: record.identity,
    probeCost: record.cost,
    trajectories: indexed.map(trajectory => ({
      id: trajectory.id,
      anchored: trajectory.anchored,
      role: trajectory.role,
      directions: trajectory.directions,
      reversal: trajectory.reversal,
      reversals: trajectory.reversals,
      samples: trajectory.samples.map(sample => ({
        probe: sample.probe, direction: sample.direction, role: sample.definition.role,
      })),
    })),
    fields,
    ambiguousStates,
    verificationGaps,
    anchorGap,
  };
}

export function trajectoryFingerprint(trajectory) {
  return fingerprint(trajectory.frames);
}
