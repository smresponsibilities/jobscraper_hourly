// scripts/test-integration.ts — TICKET TEST-FAST-01 complement.
// Browser-launching / fixture-replay tests that used to make `test:fast`
// take 174s now live here. `npm run test:fast` stays a pure in-memory gate.
import { spawn } from 'node:child_process';

const SLOW_BROWSER_UNIT_TESTS = [
  'src/autoapply/autoapply.test.ts',
  'src/autoapply/gen-114-122.test.ts',
  'src/autoapply/gen-123-128.test.ts',
  'src/autoapply/gen-144-149.test.ts',
  'src/autoapply/authentication.test.ts',
  'src/autoapply/interactions.test.ts',
  'src/autoapply/submission.test.ts',
  'src/autoapply/recovery.test.ts',
  'src/autoapply/worker.test.ts',
  'src/autoapply/dynamic-form.test.ts',
  'src/autoapply/guardrails/browser-and-pdf.test.ts',
  'src/autoapply/guardrails/widgets-readback.test.ts',
  'src/autoapply/workday/loop-guards.test.ts',
  'src/autoapply/perf-and-event-loop.test.ts',
];

function run(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { shell: false, stdio: 'inherit', env: process.env });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const typecheck = await run('npx', ['tsc', '-p', 'tsconfig.typecheck.json']);
  if (typecheck !== 0) process.exit(typecheck);
  const unit = await run('npx', ['tsx', '--test', '--test-concurrency=1', ...SLOW_BROWSER_UNIT_TESTS]);
  if (unit !== 0) process.exit(unit);
  const gaps = await run('npx', ['tsx', 'scripts/replay-field-gaps.ts']);
  process.exit(gaps);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});