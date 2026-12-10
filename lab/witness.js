import { analyze } from '../inference/solve.js';
import { geometry, interpreted, rawValue, agrees } from '../inference/encoding.js';
import { check, label } from '../protocol/rules.js';

function candidatePair(plan, field, left, right) {
  const entry = plan.fields.find(item => item.id === field);
  if (!entry) return [];
  const index = new Map(entry.candidates.map(candidate => [candidate.id, candidate]));
  return [index.get(left), index.get(right)];
}

function slice(payload, candidate) {
  const { start, end } = geometry(candidate);
  return { start, end, hex: payload.subarray(start, end).toString('hex') };
}

function compareTrial(trial, field, a, b) {
  const reference = trial.definition.reference[field];
  const left = interpreted(trial.payload, a);
  const right = interpreted(trial.payload, b);
  const agreesA = reference === null ? null : agrees(rawValue(trial.payload, a), a, reference);
  const agreesB = reference === null ? null : agrees(rawValue(trial.payload, b), b, reference);
  const classification = reference === null ? 'unreferenced' :
    agreesA && agreesB ? 'both-agree' : agreesA ? 'left-only' : agreesB ? 'right-only' : 'neither';
  return {
    probe: trial.id,
    role: trial.definition.role,
    reference,
    left: { ...left, bytes: slice(trial.payload, a), agrees: agreesA },
    right: { ...right, bytes: slice(trial.payload, b), agrees: agreesB },
    classification,
  };
}

export function compareWitness(plan, record, field, first, second) {
  label(field, 'field');
  label(first, 'left candidate');
  label(second, 'right candidate');
  check(first !== second, 'ARGUMENTS', 'choose two different candidates');
  const [a, b] = candidatePair(plan, field, first, second);
  check(a && b, 'FIELD_NOT_FOUND', 'unknown field or candidate');
  const information = analyze(plan, record);
  const local = information.fields.find(item => item.id === field);
  const rows = record.trials.map(trial => compareTrial(trial, field, a, b));
  const distinct = rows.filter(row => ['left-only', 'right-only'].includes(row.classification));
  return {
    identity: record.identity,
    field,
    alternatives: [
      { id: first, fitting: local.surviving.includes(first),
        seenInCompleteLayout: information.layouts.some(layout => layout.some(item =>
          item.field === field && item.candidate.id === first)) },
      { id: second, fitting: local.surviving.includes(second),
        seenInCompleteLayout: information.layouts.some(layout => layout.some(item =>
          item.field === field && item.candidate.id === second)) },
    ],
    counts: {
      all: rows.length,
      decisiveFitting: distinct.filter(row => row.role !== 'verify').length,
      decisiveVerification: distinct.filter(row => row.role === 'verify').length,
    },
    globalSearchComplete: information.search.complete,
    trials: rows,
  };
}
