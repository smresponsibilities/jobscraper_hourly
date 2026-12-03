import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * TICKET TEST-FAST-01: `npm run test:fast` must finish in under 20s.
 * Pure in-memory unit tests run here. Browser-launching and fixture-replay
 * tests live in `npm run test:integration` (scripts/test-integration.ts).
 */

// Files verified import-free of playwright/patchright/camoufox: they never
// touch a browser. Partitioned into 3 parallel processes because tsx startup
// dominates and TICKET TEST-FAST-01 caps the whole run at 20s.
const FAST_UNIT_PARTITIONS: string[][] = [
  [
    'src/autoapply/answers.test.ts',
    'src/autoapply/answers/epic4-answers.test.ts',
    'src/autoapply/answers/llm-field-resolver.test.ts',
    'src/autoapply/grounded-model.test.ts',
    'src/autoapply/extension-answer-safety.test.ts',
    'src/autoapply/gen-114-122.test.ts',
    'src/autoapply/gen-123-128.test.ts',
    'src/autoapply/gen-144-149.test.ts',
  ],
  [
    'src/autoapply/guardrails/ats-rate-limiter.test.ts',
    'src/autoapply/guardrails/circuit-breaker.test.ts',
    'src/autoapply/guardrails/disk-guard.test.ts',
    'src/autoapply/guardrails/liveness-and-quarantine.test.ts',
    'src/autoapply/watchdog-timer.test.ts',
    'src/autoapply/gen-434-watchdog.test.ts',
    'src/autoapply/overnight/overnight-controller.test.ts',
    'src/autoapply/gen-164-171.test.ts',
  ],
  [
    'src/autoapply/store.test.ts',
    'src/autoapply/network-proof.test.ts',
    'src/autoapply/mailbox.test.ts',
    'src/autoapply/mail-evidence.test.ts',
    'src/autoapply/acceptance.test.ts',
    'src/autoapply/gen-228-234.test.ts',
  ],
];

interface Task {
  name: string;
  cmd: string;
  args: string[];
}

function runTask(task: Task): Promise<{ name: string; code: number; ms: number; output: string }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'cmd.exe' : task.cmd;
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', task.cmd, ...task.args] : task.args;
    const child = spawn(cmd, args, {
      shell: false,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d: Buffer) => {
      output += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      output += d.toString();
    });
    child.on('close', (code) => {
      resolve({ name: task.name, code: code ?? 1, ms: Date.now() - started, output });
    });
  });
}

function getChangedTsFiles(): string[] {
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD'], { encoding: 'utf8' });
    return out
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f.endsWith('.ts') && fs.existsSync(path.resolve(process.cwd(), f)));
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const changedOnly = process.argv.includes('--changed');
  const changedFiles = changedOnly ? getChangedTsFiles() : [];
  const fastUnitFiles = FAST_UNIT_PARTITIONS.filter((p) => p.every((f) => fs.existsSync(path.resolve(process.cwd(), f))));

  const tasks: Task[] = [
    // TICKET TEST-FAST-01: typecheck moved to `test:integration` — tsc alone
    // takes ~60s on this repo and no in-memory unit check needs it.
    { name: 'invariants', cmd: 'npx', args: ['tsx', 'scripts/check-invariants.ts'] },
    // unit:fast runs 3 isolated in-memory partitions in parallel.
    ...fastUnitFiles.map((partition, idx) => ({
      name: `unit:fast:${idx + 1}`,
      cmd: 'npx',
      args: ['tsx', '--test', '--test-concurrency=1', ...partition],
    })),
  ];

  if (changedOnly && changedFiles.length > 0) {
    const lintable = changedFiles.filter(
      (f) =>
        f.startsWith('src/autoapply/guardrails/') ||
        f.startsWith('src/autoapply/workday/') ||
        f.startsWith('src/autoapply/answers/') ||
        f.startsWith('src/autoapply/overnight/') ||
        f === 'src/autoapply/widgets.ts' ||
        f === 'src/autoapply/workday-wizard.ts' ||
        f === 'src/autoapply/workday-entry.ts'
    );
    if (lintable.length > 0) {
      tasks.push({ name: 'eslint:changed', cmd: 'npx', args: ['eslint', ...lintable] });
    }
  }

  const started = Date.now();
  const results = await Promise.all(tasks.map(runTask));

  let failed = false;
  for (const r of results) {
    const status = r.code === 0 ? 'PASS' : 'FAIL';
    console.log(`[${status}] ${r.name.padEnd(16)} ${(r.ms / 1000).toFixed(2)}s`);
    if (r.code !== 0) {
      failed = true;
      console.error(`\n--- ${r.name} output ---\n${r.output.trim()}\n`);
    }
  }

  const wall = ((Date.now() - started) / 1000).toFixed(2);
  console.log(`\nTotal wall time: ${wall}s`);
  if (Number(wall) > 20) {
    console.error('TICKET TEST-FAST-01 FAILED: npm run test:fast must stay under 20 seconds.');
    process.exit(1);
  }
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
