import { migrate, openDatabase } from '../src/server/db/index.js';
import { reconcileAttempt } from '../src/server/jobs/attempts.js';

type Arguments = { attemptId: string; reason: string; action: 'release' | 'settle'; actualUsdMicros?: number };

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

function parseArguments(args: string[]): Arguments {
  const attemptId = valueAfter(args, '--attempt');
  const reason = valueAfter(args, '--reason');
  const release = args.includes('--release');
  const settleValue = valueAfter(args, '--settle');
  if (!attemptId || !reason?.trim() || release === (settleValue !== undefined)) {
    throw new TypeError('usage: pnpm reconcile -- --attempt <id> (--release | --settle <micros>) --reason "..."');
  }
  if (release) return { attemptId, reason, action: 'release' };
  const actualUsdMicros = Number(settleValue);
  if (!Number.isSafeInteger(actualUsdMicros) || actualUsdMicros < 0) throw new TypeError('--settle must be a non-negative integer');
  return { attemptId, reason, action: 'settle', actualUsdMicros };
}

const input = parseArguments(process.argv.slice(2));
const db = openDatabase();
try {
  migrate(db);
  const attempt = reconcileAttempt(db, input.attemptId, input.action === 'release'
    ? { action: 'release', reason: input.reason }
    : { action: 'settle', actualUsdMicros: input.actualUsdMicros!, reason: input.reason });
  console.log(JSON.stringify({ attemptId: attempt.id, jobId: attempt.jobId, state: attempt.state }));
} finally {
  db.close();
}
