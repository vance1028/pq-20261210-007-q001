import { predict } from '../inference/encoding.js';
import { spendLimit } from './budget.js';
import { settingsKey } from '../protocol/coverage.js';

const PLANNING_BUDGET = 1200000;
const TOP_PROBES = 8;

function prediction(layout, probe, size) {
  const bytes = new Int16Array(size).fill(-1);
  for (const { field, candidate } of layout) {
    const reference = probe.reference[field];
    if (reference === null) continue;
    const expected = predict(reference, candidate);
    if (expected === null) return { representable: false, bytes };
    expected.forEach((byte, index) => { bytes[candidate.offset + index] = byte; });
  }
  return { representable: true, bytes };
}

function incompatible(left, right) {
  if (!left.representable || !right.representable) return true;
  for (let index = 0; index < left.bytes.length; index++) {
    const a = left.bytes[index];
    const b = right.bytes[index];
    if (a !== -1 && b !== -1 && a !== b) return true;
  }
  return false;
}

function split(layouts, probe, size) {
  const guesses = layouts.map(layout => prediction(layout, probe, size));
  const neighbors = guesses.map(item => Number(item.representable));
  let pairs = 0;
  let rejectedByReference = 0;
  for (const guess of guesses) {
    if (!guess.representable) rejectedByReference += 1;
  }
  for (let i = 0; i < guesses.length; i++) {
    for (let j = i + 1; j < guesses.length; j++) {
      if (incompatible(guesses[i], guesses[j])) pairs += 1;
      else {
        neighbors[i] += 1;
        neighbors[j] += 1;
      }
    }
  }
  return {
    worstRemaining: Math.max(...neighbors),
    incompatiblePairs: pairs,
    rejectedByReference,
  };
}

function compare(a, b) {
  return a.worstRemaining - b.worstRemaining || b.incompatiblePairs - a.incompatiblePairs ||
    a.cost - b.cost || (a.probe < b.probe ? -1 : a.probe > b.probe ? 1 : 0);
}

function shortageOptions(result, probes) {
  return probes.map(probe => ({
    probe: probe.id,
    role: probe.role,
    cost: probe.cost,
    covers: result.shortages.filter(item => probe.reference[item.field] !== null &&
      (probe.role === item.role || (probe.role === 'offer' && item.role === 'fit')) &&
      (item.role === 'verify' || !result.referenceGroups[item.field].some(group => group.settings === settingsKey(probe))))
      .map(({ field, role }) => ({ field, role })),
  })).filter(probe => probe.covers.length)
    .sort((a, b) => b.covers.length - a.covers.length || a.cost - b.cost ||
      (a.probe < b.probe ? -1 : a.probe > b.probe ? 1 : 0));
}

export function recommend(plan, result) {
  const { available: remaining, reserve, forFit } = spendLimit(plan, result);
  const tried = new Set(result.includedProbes.map(entry => entry.id));
  const unused = plan.probes.filter(probe => !tried.has(probe.id) && probe.cost <= remaining);
  const common = { remaining, reserve, forFit, candidates: result.search.layoutCount };
  if (result.outcome === 'search-limited' || result.outcome === 'inconsistent' ||
    result.outcome === 'verification-failed') {
    return { ...common, reason: result.outcome, probes: [] };
  }
  if (result.outcome === 'qualified') return { ...common, reason: 'already-qualified', probes: [] };
  if (result.outcome === 'more-evidence') {
    const choices = shortageOptions(result, unused.filter(probe => probe.role === 'verify' || probe.cost <= forFit))
      .slice(0, TOP_PROBES);
    return { ...common, reason: choices.length ? 'fill-evidence' : 'no-affordable-evidence', probes: choices };
  }
  if (reserve.minimum === null) return { ...common, reason: 'verification-budget-unresolved', probes: [] };
  const offers = unused.filter(probe => probe.role !== 'verify' && probe.cost <= forFit);
  const pairs = result.layouts.length * (result.layouts.length - 1) / 2;
  if (offers.length * pairs > PLANNING_BUDGET) {
    return { ...common, reason: 'planning-limited', probes: [], pairEvaluations: offers.length * pairs };
  }
  const choices = offers.map(probe => ({
    probe: probe.id,
    role: probe.role,
    cost: probe.cost,
    ...split(result.layouts, probe, plan.payloadBytes),
  })).filter(probe => probe.worstRemaining > 0 && probe.worstRemaining < result.layouts.length)
    .sort(compare).slice(0, TOP_PROBES);
  return { ...common, reason: choices.length ? 'distinguish-layouts' : 'no-affordable-discriminator', probes: choices };
}
