import { analyze } from '../inference/solve.js';
import { agrees, geometry, interpreted } from '../inference/encoding.js';
import { check, label } from '../protocol/rules.js';
import { usableReferenceGroups } from '../protocol/coverage.js';

const MAX_SAMPLES_IN_REPORT = 32;

function trialEvidence(trial, field, candidate) {
  const reference = trial.definition.reference[field];
  const measurement = interpreted(trial.payload, candidate);
  return {
    probe: trial.id,
    role: trial.definition.role,
    reference,
    measurement,
    verdict: reference === null ? 'no-reference' :
      agrees(measurement.raw, candidate, reference) ? 'agrees' : 'disagrees',
    bytes: trial.payload.subarray(geometry(candidate).start, geometry(candidate).end).toString('hex'),
  };
}

function collisions(plan, result, field, candidate) {
  const wanted = geometry(candidate);
  return result.fields.filter(item => item.id !== field).map(item => {
    const { candidates } = plan.fields.find(entry => entry.id === item.id);
    const available = new Map(candidates.map(entry => [entry.id, entry]));
    const blocked = item.surviving.filter(id => Boolean(geometry(available.get(id)).mask & wanted.mask));
    return { field: item.id, blocked, surviving: item.surviving.length,
      fullyBlocked: item.surviving.length > 0 && blocked.length === item.surviving.length };
  }).filter(item => item.blocked.length);
}

export function explainCandidate(plan, record, field, candidateId) {
  label(field, 'field');
  label(candidateId, 'candidate');
  const definition = plan.fields.find(item => item.id === field);
  const candidate = definition?.candidates.find(item => item.id === candidateId);
  check(candidate, 'FIELD_NOT_FOUND', `unknown candidate ${field}/${candidateId}`);
  const result = analyze(plan, record);
  const domain = result.fields.find(item => item.id === field);
  const geometryConflicts = collisions(plan, result, field, candidate);
  const observed = record.trials.map(trial => trialEvidence(trial, field, candidate));
  const fitting = observed.filter(evidence => evidence.role !== 'verify');
  const checks = observed.filter(evidence => evidence.role === 'verify');
  const fittingDisagreements = fitting.filter(evidence => evidence.verdict === 'disagrees');
  const verificationDisagreements = checks.filter(evidence => evidence.verdict === 'disagrees');
  const matchingLayouts = result.layouts.filter(layout => layout.some(
    member => member.field === field && member.candidate.id === candidateId));
  let status = 'globally-possible';
  if (!domain.surviving.includes(candidateId)) status = 'locally-rejected';
  else if (!matchingLayouts.length) status = result.search.complete ? 'globally-excluded' : 'search-undecided';
  else if (verificationDisagreements.length) status = 'verification-disagrees';
  const { start, end } = geometry(candidate);
  return {
    field,
    unit: definition.unit,
    candidate,
    range: { start, end },
    status,
    captures: record.identity,
    local: { observed: fitting.length, referenced: domain.fit, disagreements: fittingDisagreements.length },
    independent: {
      observed: checks.length,
      referenced: checks.filter(item => item.reference !== null).length,
      disagreements: verificationDisagreements.length,
    },
    global: { complete: result.search.complete, matchingLayouts: matchingLayouts.length, geometryConflicts,
      representative: matchingLayouts[0]?.map(member => ({ field: member.field, candidate: member.candidate.id })) ?? null },
    evidence: {
      disagreements: [...fittingDisagreements, ...verificationDisagreements].slice(0, MAX_SAMPLES_IN_REPORT),
      otherObservations: observed.filter(item => item.verdict !== 'disagrees').slice(0, MAX_SAMPLES_IN_REPORT),
      totalTrials: observed.length,
    },
  };
}

function uniqueValues(values) {
  return [...new Set(values)].sort((a, b) => a - b);
}

function span(definition, trials, role) {
  const involved = trials.filter(trial => role === 'fit' ?
    trial.definition.role !== 'verify' : trial.definition.role === 'verify');
  const known = involved.filter(trial => trial.definition.reference[definition.id] !== null);
  const refs = uniqueValues(known.map(trial => trial.definition.reference[definition.id]));
  return { uniqueReferences: refs, probes: known.map(item => item.id), withoutReference: involved.length - known.length };
}

export function coverageReport(plan, record) {
  const result = analyze(plan, record);
  const tried = new Set(record.trials.map(trial => trial.id));
  const pending = plan.probes.filter(probe => !tried.has(probe.id));
  const remainingCost = plan.maxCost - record.cost;
  const individual = plan.fields.map(definition => {
    const fit = span(definition, record.trials, 'fit');
    const verify = span(definition, record.trials, 'verify');
    const a = new Set(fit.uniqueReferences);
    const b = new Set(verify.uniqueReferences);
    return {
      field: definition.id,
      fit,
      verify,
      referenceGroups: usableReferenceGroups(record.trials, definition.id),
      independentValues: verify.uniqueReferences.filter(value => !a.has(value)),
      coveredOnlyInFit: fit.uniqueReferences.filter(value => !b.has(value)),
      pending: pending.filter(probe => probe.reference[definition.id] !== null).map(probe => ({
        id: probe.id, role: probe.role, cost: probe.cost, affordable: probe.cost <= remainingCost,
      })),
    };
  });
  return {
    identity: record.identity,
    outcome: result.outcome,
    requirements: plan.minimum,
    remainingCost,
    fields: individual,
    shortages: result.shortages,
  };
}
