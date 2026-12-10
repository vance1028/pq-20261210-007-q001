import { agrees, findDisagreement, geometry, interpreted, rawValue } from './encoding.js';
import { knownObservations, referencesSeen } from '../protocol/coverage.js';

const SEARCH_NODE_LIMIT = 250000;
const LAYOUT_LIMIT = 512;
const REJECTION_EXAMPLES = 3;

function calibrate(field, trials) {
  const fit = trials.filter(trial => trial.definition.role !== 'verify' &&
    trial.definition.reference[field.id] !== null);
  const rejected = [];
  const viable = [];
  for (const candidate of field.candidates) {
    const misses = [];
    let mismatches = 0;
    for (const trial of fit) {
      const reference = trial.definition.reference[field.id];
      const observed = rawValue(trial.payload, candidate);
      if (!agrees(observed, candidate, reference)) {
        mismatches += 1;
        if (misses.length < REJECTION_EXAMPLES) {
          misses.push({ trial: trial.id, expected: reference, observed: interpreted(trial.payload, candidate) });
        }
      }
    }
    if (mismatches) rejected.push({ candidate: candidate.id, mismatches, examples: misses });
    else viable.push({ candidate, mask: geometry(candidate).mask });
  }
  return { id: field.id, fit: knownObservations(trials, field.id, 'fit').size, viable, rejected };
}

function pattern(layout) {
  return layout.map(({ field, candidate }) => `${field}=${candidate.id}`).join(',');
}

function enumerate(domains) {
  const ordered = domains.slice().sort((a, b) => a.viable.length - b.viable.length ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const scratch = new Array(ordered.length);
  const layouts = [];
  let visits = 0;
  let peakDepth = 0;
  let complete = true;
  let overlaps = 0;
  function search(i, occupied) {
    peakDepth = Math.max(peakDepth, i);
    if (i === ordered.length) {
      if (layouts.length === LAYOUT_LIMIT) {
        complete = false;
        return;
      }
      layouts.push(scratch.slice().sort((a, b) => a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
      return;
    }
    const field = ordered[i];
    for (const { mask, candidate } of field.viable) {
      visits += 1;
      if (visits > SEARCH_NODE_LIMIT) {
        complete = false;
        return;
      }
      if (occupied & mask) {
        overlaps += 1;
        continue;
      }
      scratch[i] = { field: field.id, candidate };
      search(i + 1, occupied | mask);
      if (!complete) return;
    }
  }
  search(0, 0n);
  layouts.sort((a, b) => pattern(a).localeCompare(pattern(b), 'en'));
  return { layouts, complete, visits, overlaps, peakDepth };
}

function verify(layout, trials) {
  const tests = trials.filter(trial => trial.definition.role === 'verify');
  const coverage = new Map(layout.map(member => [member.field, 0]));
  const mismatches = [];
  for (const trial of tests) {
    for (const { field, candidate } of layout) {
      const value = trial.definition.reference[field];
      if (value === null) continue;
      coverage.set(field, coverage.get(field) + 1);
      const issue = findDisagreement(trial.payload, field, candidate, value);
      if (issue) mismatches.push({ trial: trial.id, ...issue });
    }
  }
  return { coverage: Object.fromEntries(coverage), mismatches };
}

export function analyze(plan, record) {
  const domains = plan.fields.map(item => calibrate(item, record.trials));
  const { layouts, complete, visits, overlaps, peakDepth } = enumerate(domains);
  const validation = layouts.length === 1 && complete ? verify(layouts[0], record.trials) : null;
  const includedProbes = record.trials.map(trial => ({ id: trial.id, role: trial.definition.role }));
  const shortages = domains.flatMap(item => {
    const needs = [];
    if (item.fit < plan.minimum.fit) {
      needs.push({ field: item.id, role: 'fit', observed: item.fit, need: plan.minimum.fit });
    }
    const held = knownObservations(record.trials, item.id, 'verify').size;
    if (held < plan.minimum.verify) {
      needs.push({ field: item.id, role: 'verify', observed: held, need: plan.minimum.verify });
    }
    return needs;
  });
  let outcome;
  if (!complete) outcome = 'search-limited';
  else if (!layouts.length) outcome = 'inconsistent';
  else if (layouts.length > 1) outcome = 'ambiguous';
  else if (validation.mismatches.length) outcome = 'verification-failed';
  else if (shortages.length) outcome = 'more-evidence';
  else outcome = 'qualified';
  return {
    outcome,
    identity: record.identity,
    probeCost: record.cost,
    includedProbes,
    referenceGroups: Object.fromEntries(domains.map(({ id }) => [id, referencesSeen(record.trials, id, 'fit')])),
    fields: domains.map(({ id, fit, viable, rejected }) => ({
      id,
      fit,
      surviving: viable.map(({ candidate }) => candidate.id),
      rejected,
    })),
    layouts,
    search: { complete, visits, overlaps, peakDepth, layoutCount: layouts.length },
    shortages,
    validation,
  };
}
