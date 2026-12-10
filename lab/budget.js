const VERIFICATION_GRID_LIMIT = 16000;

function satisfied(vector) {
  return vector.every(count => count === 0);
}

function label(vector) {
  return vector.join(',');
}

function stateOverBudget(cost, available, best) {
  return cost > available || (best !== null && cost >= best.cost);
}

function optionFor(probe, needs) {
  return {
    id: probe.id,
    cost: probe.cost,
    covers: needs.map(item => Number(probe.reference[item.field] !== null)),
  };
}

function auditChoice(candidate, best) {
  if (!best || candidate.cost < best.cost) return candidate;
  return best;
}

export function reserveValidation(plan, result, remaining) {
  const needs = result.shortages.filter(item => item.role === 'verify');
  const outstanding = needs.map(item => item.need - item.observed);
  if (satisfied(outstanding)) return { status: 'covered', minimum: 0, probes: [] };
  const observed = new Set(result.includedProbes.map(probe => probe.id));
  const choices = plan.probes.filter(probe => probe.role === 'verify' && !observed.has(probe.id))
    .map(probe => optionFor(probe, needs)).filter(probe => probe.covers.some(Boolean));
  const states = new Map();
  states.set(label(outstanding), { remaining: outstanding, cost: 0, probes: [] });
  let best = null;
  for (const choice of choices) {
    const next = new Map(states);
    for (const state of states.values()) {
      const cost = state.cost + choice.cost;
      if (stateOverBudget(cost, remaining, best)) continue;
      const reduced = state.remaining.map((count, index) => Math.max(0, count - choice.covers[index]));
      const key = label(reduced);
      const known = next.get(key);
      if (known && known.cost <= cost) continue;
      const candidate = { remaining: reduced, cost, probes: [...state.probes, choice.id] };
      if (satisfied(reduced)) best = auditChoice(candidate, best);
      next.set(key, candidate);
      if (next.size > VERIFICATION_GRID_LIMIT) {
        return { status: 'calculation-limited', minimum: null, probes: [] };
      }
    }
    states.clear();
    for (const [key, state] of next) states.set(key, state);
  }
  if (!best) return { status: 'cannot-cover', minimum: null, probes: [] };
  return { status: 'reserved', minimum: best.cost, probes: best.probes };
}

export function spendLimit(plan, result) {
  const available = plan.maxCost - result.probeCost;
  const reserve = reserveValidation(plan, result, available);
  return {
    available,
    reserve,
    forFit: reserve.minimum === null ? 0 : available - reserve.minimum,
  };
}
