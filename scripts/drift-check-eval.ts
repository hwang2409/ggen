// Paid eval of the keyframe and clip drift checks over the recorded fixtures in tests/fixtures/drift-check/eval.
// Each fixture is the exact image the app sends (the strip or still the app's builders made from a recorded run)
// and the stored shot data. The real fal vision adapter and the app judge run on each one; every call goes through
// the app spend ledger with its caps set by the same code the spend settings API uses.
//
//   pnpm exec tsx scripts/drift-check-eval.ts --paid [--only b3,c1:clip] [--cap 0.07] [--ledger var/drift-eval.sqlite] [--out results.json]
//   pnpm exec tsx scripts/drift-check-eval.ts --rejudge results.json [--rejudge more.json] [--only b3]
//
// --only     run only these fixtures: an id runs both subjects, id:clip or id:keyframe runs one.
// --cap      the ledger cap in dollars; no call starts whose reserve would pass it. The default is the sum of the
//            selected checks' reserves (about $0.83 for all 26), so a run with a new ledger never stops on it.
// --ledger   keep the ledger in this file, so the cap holds across reruns; default is a new temporary database.
// --out      write the raw model outputs and usage as JSON.
// --rejudge  free: apply the current judge and cases to the model outputs a --out file recorded; no network call.
// Not run in CI: it needs FAL_AI_KEY (or FAL_KEY). A check settles at about $0.0084, so all 26 cost about $0.22.
import dotenv from 'dotenv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { BibleCharacter, BibleProp, ShotListShot } from '../src/shared/schema/index.js';
import { UpdateSpendSettingsRequest } from '../src/shared/schema/spend.js';
import { migrate, openDatabase } from '../src/server/db/index.js';
import { createProjectRepository } from '../src/server/db/repositories/index.js';
import { createJob } from '../src/server/jobs/store.js';
import { runGeneration } from '../src/server/jobs/generation.js';
import { DriftCheckOutput, judgeDriftCheck, type DriftCheckJudgement, type DriftCheckRequest } from '../src/server/pipeline/drift-check.js';
import { FalVisionProvider } from '../src/server/providers/fal/vision.js';
import { getSpendSummary, updateSpendSettings } from '../src/server/spend/index.js';

// the mean settled cost of one check over the recorded paid runs; a check reserves about $0.029 (its token caps)
const MEASURED_CHECK_USD_MICROS = 8_400;
const CLIP_MEAN_TARGET_USD_MICROS = 12_000;
const FIXTURES = path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'drift-check', 'eval');
const Verdict = z.enum(['matches', 'review', 'differs']);
const Case = z.object({
  id: z.string().min(1),
  subject: z.enum(['clip', 'keyframe']),
  role: z.enum(['drift', 'control']),
  expected: z.array(Verdict).min(1),
  // at least one finding must name the keyframe as its source
  keyframeSource: z.boolean().optional(),
  note: z.string(),
  image: z.string().regex(/^[\w-]+\.jpg$/),
  shot: ShotListShot,
  subjects: z.object({ characters: z.array(BibleCharacter), props: z.array(BibleProp) }),
  // the actions of the episode's later shots, as the app sends them
  later: z.array(z.string()).optional(),
  // a clip check's cast reference pictures, each the still the app's builder cut from the approved reference
  references: z.array(z.object({ slug: z.string(), image: z.string().regex(/^[\w-]+\.jpg$/) })).optional(),
});
type Case = z.infer<typeof Case>;
type Outcome = {
  id: string; subject: Case['subject']; role: Case['role']; expected: Case['expected']; keyframeSource: boolean;
  verdict?: DriftCheckJudgement['verdict']; findings?: DriftCheckJudgement['findings']; error?: string;
  reservedUsdMicros: number; settledUsdMicros: number; output?: unknown; usage?: unknown; pass: boolean;
};

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`;
const passes = (outcome: Omit<Outcome, 'pass'>) => outcome.verdict !== undefined && outcome.expected.includes(outcome.verdict)
  && (!outcome.keyframeSource || Boolean(outcome.findings?.some((finding) => finding.source === 'keyframe')));

function selected(cases: Case[], only: string | undefined): Case[] {
  if (!only) return cases;
  const wanted = only.split(',').map((item) => item.trim()).filter(Boolean);
  // in the order given, so a capped run spends on the first fixtures named
  const picked = [...new Set(wanted.flatMap((want) => cases.filter((item) => want === item.id || want === `${item.id}:${item.subject}`)))];
  const unknown = wanted.filter((want) => !cases.some((item) => want === item.id || want === `${item.id}:${item.subject}`));
  if (unknown.length) throw new Error(`unknown fixtures: ${unknown.join(', ')}`);
  return picked;
}

function request(item: Case): DriftCheckRequest {
  const image = path.join(FIXTURES, item.image);
  const base = { shot: item.shot, subjects: item.subjects, ...(item.later?.length ? { later: item.later } : {}), keyframe: { assetId: item.id, localPath: image } };
  const castReferences = (item.references ?? []).map(({ slug, image: file }) => ({ slug, assetId: `${item.id}:${slug}`, localPath: path.join(FIXTURES, file) }));
  return item.subject === 'clip' ? { kind: 'clipCheck', input: { ...base, ...(castReferences.length ? { castReferences } : {}), clip: { assetId: item.id, localPath: image } } } : { kind: 'keyframeCheck', input: base };
}

const reserveOf = (item: Case) => new FalVisionProvider(async () => Buffer.alloc(0), async () => Buffer.alloc(0)).estimate(request(item)).usdMicros;

function printTotals(outcomes: Outcome[], settledUsdMicros: number, capUsdMicros?: number) {
  const drift = outcomes.filter((item) => item.role === 'drift');
  const controls = outcomes.filter((item) => item.role === 'control' && item.subject === 'clip');
  const keyframeControls = outcomes.filter((item) => item.role === 'control' && item.subject === 'keyframe');
  // a failed check is billed too, so it counts toward the mean
  const clips = outcomes.filter((item) => item.subject === 'clip');
  const clipMean = clips.length ? clips.reduce((sum, item) => sum + item.settledUsdMicros, 0) / clips.length : 0;
  const line = (ok: boolean, text: string) => console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`);
  console.log('\ntargets');
  line(drift.every((item) => item.pass), `drift fixtures get their expected verdict (keyframe-sourced findings say keyframe): ${drift.filter((item) => item.pass).length}/${drift.length}`);
  // a control is flagged by any finding: review asks the user to look, as differs does
  const flagged = (items: Outcome[]) => items.filter((item) => item.verdict !== 'matches').length;
  line(flagged(controls) === 0, `clean clip controls flagged or failed: ${flagged(controls)}/${controls.length} (target 0)`);
  line(flagged(keyframeControls) === 0, `clean keyframes flagged or failed: ${flagged(keyframeControls)}/${keyframeControls.length} (target 0)`);
  line(clipMean <= CLIP_MEAN_TARGET_USD_MICROS, `mean settled cost per clip check: ${usd(clipMean)} over ${clips.length} (target <= ${usd(CLIP_MEAN_TARGET_USD_MICROS)})`);
  console.log(`ledger settled total: ${usd(settledUsdMicros)}${capUsdMicros === undefined ? ' (recorded)' : ` (cap ${usd(capUsdMicros)})`}`);
}

function printOutcome(outcome: Outcome) {
  console.log(`\n${outcome.pass ? 'pass' : 'FAIL'}  ${outcome.id}:${outcome.subject}  expected ${outcome.expected.join(' or ')}${outcome.keyframeSource ? ' (keyframe source)' : ''}  got ${outcome.verdict ?? outcome.error}  settled ${usd(outcome.settledUsdMicros)}`);
  for (const finding of outcome.findings ?? []) console.log(`      ${finding.kind}/${finding.source}: ${finding.text}`);
}

const Recorded = z.object({
  outcomes: z.array(z.object({ id: z.string(), subject: Case.shape.subject, output: z.unknown().optional(), error: z.string().optional(), settledUsdMicros: z.number(), reservedUsdMicros: z.number() })),
});

/** Re-applies the current judge to recorded model outputs at their recorded cost. */
function rejudge(files: string[], cases: Case[]) {
  const outcomes: Outcome[] = [];
  for (const file of files) {
    for (const recorded of Recorded.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).outcomes) {
      const item = cases.find((candidate) => candidate.id === recorded.id && candidate.subject === recorded.subject);
      if (!item) continue;
      const base = { id: item.id, subject: item.subject, role: item.role, expected: item.expected, keyframeSource: Boolean(item.keyframeSource),
        reservedUsdMicros: recorded.reservedUsdMicros, settledUsdMicros: recorded.settledUsdMicros };
      const result = recorded.output === undefined ? { ...base, error: recorded.error ?? 'check failed' }
        : { ...base, ...judgeDriftCheck(item.subject, DriftCheckOutput.parse(recorded.output), item.shot, item.subjects), output: recorded.output };
      const outcome = { ...result, pass: passes(result) };
      outcomes.push(outcome);
      printOutcome(outcome);
    }
  }
  printTotals(outcomes, outcomes.reduce((sum, item) => sum + item.settledUsdMicros, 0));
}

const flags = (args: string[], name: string) => args.flatMap((arg, index) => args[index - 1] === name ? [arg] : []);

async function main() {
  const args = process.argv.slice(2);
  const cases = selected(z.array(Case).parse(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'cases.json'), 'utf8'))), flag(args, '--only'));
  const defaultCapUsdMicros = cases.reduce((sum, item) => sum + reserveOf(item), 0);
  const recorded = flags(args, '--rejudge');
  if (recorded.length) {
    rejudge(recorded, cases);
    return;
  }
  if (!args.includes('--paid')) {
    console.error(`drift-check-eval makes paid fal calls: ${cases.length} checks at about ${usd(MEASURED_CHECK_USD_MICROS)} each (about ${usd(cases.length * MEASURED_CHECK_USD_MICROS)}). `
      + `The default cap is ${usd(defaultCapUsdMicros)}, the sum of their reserves. Run it again with --paid to continue.`);
    process.exitCode = 2;
    return;
  }
  dotenv.config({ quiet: true });
  if (!process.env.FAL_AI_KEY && !process.env.FAL_KEY) throw new Error('set FAL_AI_KEY in .env');
  const cap = flag(args, '--cap');
  const capUsdMicros = cap === undefined ? defaultCapUsdMicros : Math.round(Number(cap) * 1_000_000);
  if (!Number.isSafeInteger(capUsdMicros) || capUsdMicros <= 0) throw new Error('--cap takes a dollar amount, for example 0.07');
  const ledger = flag(args, '--ledger') ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drift-check-eval-')), 'ledger.sqlite');
  const db = openDatabase(ledger);
  try {
    migrate(db);
    // the same validation and update the spend settings route runs
    if (!updateSpendSettings(db, UpdateSpendSettingsRequest.parse({ plannedCapUsdMicros: capUsdMicros, hardCapUsdMicros: capUsdMicros }))) {
      throw new Error('the ledger already holds more than the cap');
    }
    const project = createProjectRepository(db).create({ logline: 'Drift check eval.', providerMode: 'fal', targetSeconds: 12 });
    const outcomes: Outcome[] = [];
    for (const item of cases) {
      const check = request(item);
      // each fixture is the builder's output: the adapter sends it unchanged (the strip, the still, or a reference still)
      const image = fs.readFileSync(path.join(FIXTURES, item.image));
      const provider = new FalVisionProvider(async () => image, async (file) => fs.readFileSync(file));
      const reservedUsdMicros = provider.estimate(check).usdMicros;
      const before = getSpendSummary(db);
      if (before.settledUsdMicros + before.reservedUsdMicros + reservedUsdMicros > capUsdMicros) {
        console.log(`stop: ${item.id}:${item.subject} reserves ${usd(reservedUsdMicros)}; the ledger holds ${usd(before.settledUsdMicros + before.reservedUsdMicros)} of ${usd(capUsdMicros)}`);
        break;
      }
      const job = createJob(db, { type: 'generate', projectId: project.id, episodeId: null, provider: 'fal', input: check, progressTotal: 1 });
      const base = { id: item.id, subject: item.subject, role: item.role, expected: item.expected, keyframeSource: Boolean(item.keyframeSource), reservedUsdMicros };
      let result: Omit<Outcome, 'pass' | 'settledUsdMicros'>;
      try {
        const generated = await runGeneration(db, job.id, provider, check, { itemKey: `eval:${item.id}:${item.subject}` });
        if (generated.kind !== 'clipCheck' && generated.kind !== 'keyframeCheck') throw new Error(`unexpected result kind ${generated.kind}`);
        result = { ...base, ...judgeDriftCheck(item.subject, generated.check, item.shot, item.subjects), output: generated.check, usage: generated.usage };
      } catch (error) {
        result = { ...base, error: error instanceof Error ? `${error.name}: ${error.message}` : 'check failed' };
      }
      const settledUsdMicros = getSpendSummary(db).lineItems
        .filter((line) => line.jobId === job.id && line.state === 'settled')
        .reduce((sum, line) => sum + (line.actualUsdMicros ?? 0), 0);
      const outcome = { ...result, settledUsdMicros, pass: passes({ ...result, settledUsdMicros }) };
      outcomes.push(outcome);
      printOutcome(outcome);
    }
    const summary = getSpendSummary(db);
    printTotals(outcomes, summary.settledUsdMicros, capUsdMicros);
    console.log(`ledger: ${ledger}`);
    const out = flag(args, '--out');
    if (out) fs.writeFileSync(out, `${JSON.stringify({ outcomes, ledger: { settledUsdMicros: summary.settledUsdMicros, reservedUsdMicros: summary.reservedUsdMicros, lineItems: summary.lineItems } }, null, 1)}\n`);
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'drift-check-eval failed');
  process.exitCode = 1;
});
