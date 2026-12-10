import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, readTransfer, verifyTransfer } from '../evidence/transfer.js';
import { analyze } from '../inference/solve.js';
import { compareCards, translate, translateFrame } from '../lab/cards.js';
import { recommend } from '../lab/suggest.js';
import { explainCandidate, coverageReport } from '../lab/explain.js';
import { compareWitness } from '../lab/witness.js';
import { acquireTrusted } from '../protocol/acquire.js';
import { readPlan } from '../protocol/plan.js';
import { readRecord } from '../protocol/trials.js';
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

acquire-trusted 只启动本地可信的台架程序。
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
]);

export async function run(args) {
  const [option, directory, verb, ...rest] = args;
  const command = table.get(verb);
  check(option === '--archive' && directory && command, 'ARGUMENTS', synopsis);
  check(rest.length >= command.min && rest.length <= command.max && rest.every(Boolean),
    'ARGUMENTS', `invalid arguments for ${verb}\n${synopsis}`);
  return command.execute(new EvidenceArchive(directory), rest);
}
