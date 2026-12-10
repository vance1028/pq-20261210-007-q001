import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, readTransfer, verifyTransfer } from '../evidence/transfer.js';
import { analyze } from '../inference/solve.js';
import { analyzeTrajectories } from '../inference/trajectory.js';
import { compareCards, translate, translateFrame } from '../lab/cards.js';
import { translateTrack, translateTrackFrame } from '../lab/track-cards.js';
import { recommend } from '../lab/suggest.js';
import { explainCandidate, coverageReport } from '../lab/explain.js';
import { compareWitness } from '../lab/witness.js';
import { acquireTrusted } from '../protocol/acquire.js';
import { readPlan } from '../protocol/plan.js';
import { readRecord } from '../protocol/trials.js';
import { readTrack } from '../protocol/trajectory.js';
import { check, digest, label } from '../protocol/rules.js';

const synopsis = `Flowglass 巡检采集器校验台

node cli/main.js --archive DIRECTORY acquire-trusted PROGRAM DEVICE PLAN PROBE...
node cli/main.js --archive DIRECTORY submit PLAN CAPTURE
node cli/main.js --archive DIRECTORY list [DEVICE] [PLAN_DIGEST]
node cli/main.js --archive DIRECTORY trial CAPTURE_DIGEST PROBE
node cli/main.js --archive DIRECTORY analyze CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY suggest CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY coverage CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY explain FIELD CANDIDATE CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY witness FIELD LEFT RIGHT CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY issue CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY read CARD_DIGEST PAYLOAD_HEX
node cli/main.js --archive DIRECTORY read-frame CARD_DIGEST BUILD_DIGEST FRAME_HEX
node cli/main.js --archive DIRECTORY compare OLD_CARD_DIGEST NEW_CARD_DIGEST
node cli/main.js --archive DIRECTORY export CARD_DIGEST
node cli/main.js --archive DIRECTORY verify PACKAGE
node cli/main.js --archive DIRECTORY import PACKAGE
node cli/main.js --archive DIRECTORY submit-track PLAN TRACK_CAPTURE
node cli/main.js --archive DIRECTORY analyze-track TRACK_CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY issue-track TRACK_CAPTURE_DIGEST...
node cli/main.js --archive DIRECTORY track-trial TRACK_CAPTURE_DIGEST TRAJECTORY PROBE
node cli/main.js --archive DIRECTORY read-track TRACK_CARD_DIGEST DIRECTION PAYLOAD_HEX
node cli/main.js --archive DIRECTORY read-track-frame TRACK_CARD_DIGEST BUILD_DIGEST DIRECTION FRAME_HEX

acquire-trusted 只启动本地可信的台架程序。
DIRECTION 为 anchor、up 或 down；终点单帧读取须由来件方向选择已独立验证的读法。
`;

export function help() {
  return synopsis;
}

async function acquire(vault, [program, device, planPath, ...probes]) {
  const plan = await readPlan(planPath);
  const result = await acquireTrusted(program, device, plan, probes);
  return { ...result, archived: false };
}

async function submit(vault, [planPath, capturePath]) {
  const plan = await readPlan(planPath);
  return vault.submit(plan, await readRecord(capturePath, plan));
}

async function submitTrack(vault, [planPath, capturePath]) {
  const plan = await readPlan(planPath);
  return vault.submitTrack(plan, await readTrack(capturePath, plan));
}

async function trackAnalysis(vault, materials) {
  const { plan, record } = await vault.loadTracks(materials);
  return analyzeTrajectories(plan, record);
}

async function trackReading(vault, [id, direction, bytes]) {
  const { plan, card } = await vault.useTrackCard(id);
  return translateTrack(plan, card, bytes, direction);
}

async function framedTrackReading(vault, [id, build, direction, bytes]) {
  const { plan, card } = await vault.useTrackCard(id);
  return translateTrackFrame(plan, card, bytes, build, direction);
}

async function trackTrial(vault, [id, trajectory, probe]) {
  label(trajectory, 'trajectory');
  label(probe, 'probe');
  return vault.trackTrial(id, trajectory, probe);
}

async function listing(vault, [device, plan]) {
  if (device !== undefined) label(device, 'device filter');
  if (plan !== undefined) digest(plan, 'plan filter');
  return { captures: await vault.list({ device, plan }) };
}

async function trial(vault, [id, probe]) {
  label(probe, 'probe');
  return vault.trial(id, probe);
}

async function analysis(vault, materials) {
  const { plan, record } = await vault.loadTogether(materials);
  return analyze(plan, record);
}

async function suggestion(vault, materials) {
  const { plan, record } = await vault.loadTogether(materials);
  return recommend(plan, analyze(plan, record));
}

async function coverage(vault, materials) {
  const { plan, record } = await vault.loadTogether(materials);
  return coverageReport(plan, record);
}

async function candidate(vault, [field, name, ...materials]) {
  const { plan, record } = await vault.loadTogether(materials);
  return explainCandidate(plan, record, field, name);
}

async function witness(vault, [field, left, right, ...materials]) {
  const { plan, record } = await vault.loadTogether(materials);
  return compareWitness(plan, record, field, left, right);
}

async function verifyPackage(vault, [path]) {
  const { proof, card, sources } = verifyTransfer(await readTransfer(path));
  return { proof, card: card.id, sourceCount: sources.length };
}

async function importPackage(vault, [path]) {
  return importTransfer(vault, await readTransfer(path));
}

async function reading(vault, [id, bytes]) {
  const { plan, card } = await vault.useCard(id);
  return translate(plan, card, bytes);
}

async function framedReading(vault, [id, build, bytes]) {
  const { plan, card } = await vault.useCard(id);
  return translateFrame(plan, card, bytes, build);
}

async function comparison(vault, [first, second]) {
  const [before, after] = await Promise.all([vault.useCard(first), vault.useCard(second)]);
  return compareCards(before.card, after.card);
}

const table = new Map([
  ['acquire-trusted', { min: 4, max: 67, execute: acquire }],
  ['submit', { min: 2, max: 2, execute: submit }],
  ['list', { min: 0, max: 2, execute: listing }],
  ['trial', { min: 2, max: 2, execute: trial }],
  ['analyze', { min: 1, max: 32, execute: analysis }],
  ['suggest', { min: 1, max: 32, execute: suggestion }],
  ['coverage', { min: 1, max: 32, execute: coverage }],
  ['explain', { min: 3, max: 34, execute: candidate }],
  ['witness', { min: 4, max: 35, execute: witness }],
  ['issue', { min: 1, max: 32, execute: (vault, args) => vault.issue(args) }],
  ['read', { min: 2, max: 2, execute: reading }],
  ['read-frame', { min: 3, max: 3, execute: framedReading }],
  ['compare', { min: 2, max: 2, execute: comparison }],
  ['export', { min: 1, max: 1, execute: (vault, [id]) => exportTransfer(vault, id) }],
  ['verify', { min: 1, max: 1, execute: verifyPackage }],
  ['import', { min: 1, max: 1, execute: importPackage }],
  ['submit-track', { min: 2, max: 2, execute: submitTrack }],
  ['analyze-track', { min: 1, max: 32, execute: trackAnalysis }],
  ['issue-track', { min: 1, max: 32, execute: (vault, ids) => vault.issueTrack(ids) }],
  ['track-trial', { min: 3, max: 3, execute: trackTrial }],
  ['read-track', { min: 3, max: 3, execute: trackReading }],
  ['read-track-frame', { min: 4, max: 4, execute: framedTrackReading }],
]);

export async function run(args) {
  const [option, directory, verb, ...rest] = args;
  const command = table.get(verb);
  check(option === '--archive' && directory && command, 'ARGUMENTS', synopsis);
  check(rest.length >= command.min && rest.length <= command.max && rest.every(Boolean),
    'ARGUMENTS', `invalid arguments for ${verb}\n${synopsis}`);
  return command.execute(new EvidenceArchive(directory), rest);
}
