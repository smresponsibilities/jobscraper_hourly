import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

function getFastUnitTestFiles(): string[] {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
  const raw = pkg.scripts?.['test:autoapply:unit'] ?? '';
  // Exclude Chromium-launching / host-load timing tests from Tier 1 fast checks;
  // full `test:autoapply:unit` in `gate:full` still runs all 27 files.
  const excluded = new Set([
    'src/autoapply/guardrails/browser-and-pdf.test.ts',
    'src/autoapply/perf-and-event-loop.test.ts',
  ]);
  return raw
    .split(/\s+/)
    .filter((tok) => tok.endsWith('.test.ts') && !excluded.has(tok));
}

async function main(): Promise<void> {
  const changedOnly = process.argv.includes('--changed');
  const changedFiles = changedOnly ? getChangedTsFiles() : [];
  const fastUnitFiles = getFastUnitTestFiles();

  const tasks: Task[] = [
    { name: 'typecheck', cmd: 'npx', args: ['tsc', '-p', 'tsconfig.typecheck.json'] },
    { name: 'invariants', cmd: 'npx', args: ['tsx', 'scripts/check-invariants.ts'] },
    { name: 'bench:gaps', cmd: 'npx', args: ['tsx', 'scripts/replay-field-gaps.ts'] },
    { name: 'unit:fast', cmd: 'npx', args: ['tsx', '--test', ...fastUnitFiles] },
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

  console.log(`\nTotal wall time: ${((Date.now() - started) / 1000).toFixed(2)}s`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
