import { CHANNELS } from './wire.js';
import { check, unique } from './rules.js';

export function settingsKey(probe) {
  return CHANNELS.map(channel => probe.settings[channel]).join('/');
}

export function checkReferenceIndependence(probes, fields, minimum) {
  const verify = probes.filter(probe => probe.role === 'verify');
  const fit = probes.filter(probe => probe.role !== 'verify');
  unique(verify, settingsKey, 'independent verification setting');
  const fitted = new Map();
  for (const probe of fit) {
    const key = settingsKey(probe);
    const group = fitted.get(key) ?? new Map();
    for (const field of fields) {
      const reference = probe.reference[field.id];
      if (reference === null) continue;
      check(!group.has(field.id) || group.get(field.id) === reference,
        'INVALID_PLAN', `one setting has conflicting references for ${field.id}`);
      group.set(field.id, reference);
    }
    fitted.set(key, group);
  }
  for (const probe of verify) {
    const overlap = fitted.get(settingsKey(probe));
    check(!overlap, 'INVALID_PLAN', `verification setting ${probe.id} is also used for fitting`);
  }
  for (const field of fields) {
    const fitCount = [...fitted.values()].filter(group => group.has(field.id)).length;
    const verifyCount = verify.filter(probe => probe.reference[field.id] !== null).length;
    check(fitCount >= minimum.fit, 'INVALID_PLAN', `too few independent fitting settings for ${field.id}`);
    check(verifyCount >= minimum.verify, 'INVALID_PLAN', `too few independent verification settings for ${field.id}`);
  }
}

export function knownObservations(trials, fieldId, role) {
  const seen = new Map();
  for (const trial of trials) {
    const probe = trial.definition;
    if ((probe.role === 'verify') !== (role === 'verify')) continue;
    if (probe.reference[fieldId] === null) continue;
    const key = settingsKey(probe);
    const group = seen.get(key) ?? [];
    group.push(trial);
    seen.set(key, group);
  }
  return seen;
}

export function referencesSeen(trials, fieldId, role) {
  const groups = knownObservations(trials, fieldId, role);
  return [...groups].map(([settings, group]) => ({
    settings,
    probes: group.map(trial => trial.id),
    reference: group[0].definition.reference[fieldId],
  }));
}

export function usableReferenceGroups(trials, fieldId) {
  const fit = referencesSeen(trials, fieldId, 'fit');
  const verify = referencesSeen(trials, fieldId, 'verify');
  const observed = new Set([...fit, ...verify].flatMap(group => group.probes));
  return { fit, verify, omitted: trials.filter(trial => !observed.has(trial.id)).map(trial => trial.id) };
}
