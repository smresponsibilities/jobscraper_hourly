import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

type RuleId =
  | 'NO_SILENT_CATCH'
  | 'NO_DIRECT_AUTOMATION_ID_INPUT_ACTION'
  | 'NO_UNGUARDED_ADD_WORK_CLICK'
  | 'NO_DEFAULT_STEP_FALLBACK';

interface Violation {
  rule: RuleId;
  file: string;
  line: number;
  snippet: string;
}

interface RatchetFile {
  updatedAt: string;
  maxAllowedByRule: Record<RuleId, number>;
  maxAllowedByFile: Record<string, Record<RuleId, number>>;
}

const TARGET_DIR = path.resolve(process.cwd(), 'src/autoapply');
const RATCHET_PATH = path.resolve(process.cwd(), 'tests/baselines/invariants.ratchet.json');
const INPUT_ACTIONS = new Set(['fill', 'type', 'selectOption', 'check', 'uncheck', 'pressSequentially']);

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function isEmptyBody(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (ts.isBlock(fn.body)) {
    return fn.body.statements.length === 0;
  }
  if (ts.isIdentifier(fn.body) && fn.body.text === 'undefined') return true;
  if (ts.isVoidExpression(fn.body)) return true;
  return false;
}

function scanSourceFile(filePath: string): Violation[] {
  const relPath = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
  const content = fs.readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const violations: Violation[] = [];

  const push = (rule: RuleId, node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const snippet = node.getText(sf).replace(/\s+/g, ' ').slice(0, 90);
    violations.push({ rule, file: relPath, line: line + 1, snippet });
  };

  function visit(node: ts.Node) {
    // Rule 1a: Empty `catch {}` block
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      push('NO_SILENT_CATCH', node);
    }

    // Rule 1b: `.catch(() => {})` or `.catch(() => undefined)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length >= 1
    ) {
      const arg0 = node.arguments[0];
      if (arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) && isEmptyBody(arg0)) {
        push('NO_SILENT_CATCH', node);
      }
    }

    // Rule 2: Direct action on `[data-automation-id="..."]` locator without descendant input/control resolver
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      INPUT_ACTIONS.has(node.expression.name.text)
    ) {
      const receiverText = node.expression.expression.getText(sf);
      const hasDirectAutomationId =
        /locator\(\s*['"`]\[data-automation-id=/.test(receiverText) &&
        !/\s+(input|select|textarea)\b/.test(receiverText) &&
        !/resolveWorkdayControl/.test(receiverText);
      if (hasDirectAutomationId) {
        push('NO_DIRECT_AUTOMATION_ID_INPUT_ACTION', node);
      }
    }

    // Rule 3: Direct click on Add Work Experience / Add Education outside dedicated guarded module
    if (
      !relPath.includes('additive-guard') &&
      ts.isStringLiteralLike(node) &&
      /Add (Work Experience|Education)/.test(node.text)
    ) {
      push('NO_UNGUARDED_ADD_WORK_CLICK', node);
    }

    // Rule 4: Constant `'default_step'` hash fallback
    if (ts.isStringLiteralLike(node) && node.text === 'default_step') {
      push('NO_DEFAULT_STEP_FALLBACK', node);
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function zeroCounts(): Record<RuleId, number> {
  return {
    NO_SILENT_CATCH: 0,
    NO_DIRECT_AUTOMATION_ID_INPUT_ACTION: 0,
    NO_UNGUARDED_ADD_WORK_CLICK: 0,
    NO_DEFAULT_STEP_FALLBACK: 0,
  };
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const initRatchet = args.has('--init-ratchet');
  const tightenRatchet = args.has('--tighten-ratchet');
  const strictZero = args.has('--strict-zero');

  const files = collectTsFiles(TARGET_DIR);
  const allViolations = files.flatMap(scanSourceFile);

  const byRule = zeroCounts();
  const byFile: Record<string, Record<RuleId, number>> = {};

  for (const v of allViolations) {
    byRule[v.rule]++;
    const fileEntry = (byFile[v.file] ??= zeroCounts());
    fileEntry[v.rule]++;
  }

  console.log('\n=== Static Invariant Audit (src/autoapply) ===');
  console.table(byRule);

  const STRICT_ZERO_PREFIXES = [
    'src/autoapply/guardrails/',
    'src/autoapply/workday/',
    'src/autoapply/answers/',
    'src/autoapply/workday-wizard.ts',
    'src/autoapply/workday-entry.ts',
    'src/autoapply/widgets.ts',
    'src/autoapply/authentication.ts',
    'src/autoapply/imap-verifier.ts',
    'src/autoapply/validation-healer.ts',
    'src/autoapply/health-and-ram-watchdog.ts',
  ];

  const strictViolations = allViolations.filter((v) =>
    STRICT_ZERO_PREFIXES.some((p) => v.file === p || v.file.startsWith(p))
  );
  if (strictViolations.length > 0) {
    console.error('\n[FAIL] Zero-tolerance invariant violation in hardened modules:');
    for (const v of strictViolations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} -> ${v.snippet}`);
    }
    process.exit(1);
  }

  if (strictZero) {
    if (allViolations.length > 0) {
      for (const v of allViolations.slice(0, 30)) {
        console.error(`[${v.rule}] ${v.file}:${v.line} -> ${v.snippet}`);
      }
      console.error(`[FAIL] --strict-zero enabled: found ${allViolations.length} violations.`);
      process.exit(1);
    }
    console.log('[PASS] Zero invariant violations across src/autoapply.');
    return;
  }

  if (initRatchet) {
    const ratchet: RatchetFile = {
      updatedAt: new Date().toISOString(),
      maxAllowedByRule: byRule,
      maxAllowedByFile: byFile,
    };
    fs.mkdirSync(path.dirname(RATCHET_PATH), { recursive: true });
    fs.writeFileSync(RATCHET_PATH, JSON.stringify(ratchet, null, 2) + '\n', 'utf8');
    console.log(`[FROZEN] Initial ratchet saved to ${RATCHET_PATH}`);
    return;
  }

  if (!fs.existsSync(RATCHET_PATH)) {
    console.error(`[FAIL] Missing ratchet file at ${RATCHET_PATH}. Run with --init-ratchet once.`);
    process.exit(1);
  }

  const ratchet = JSON.parse(fs.readFileSync(RATCHET_PATH, 'utf8')) as RatchetFile;
  const failures: string[] = [];

  for (const rule of Object.keys(byRule) as RuleId[]) {
    const allowed = ratchet.maxAllowedByRule[rule] ?? 0;
    if (byRule[rule] > allowed) {
      failures.push(`Global ${rule}: found ${byRule[rule]} (ratchet max: ${allowed})`);
    }
  }

  for (const [file, counts] of Object.entries(byFile)) {
    for (const rule of Object.keys(counts) as RuleId[]) {
      const allowed = ratchet.maxAllowedByFile[file]?.[rule] ?? 0;
      if (counts[rule] > allowed) {
        failures.push(`${file} [${rule}]: found ${counts[rule]} (ratchet max: ${allowed})`);
      }
    }
  }

  if (failures.length > 0) {
    console.error('\n[FAIL] Invariant ratchet exceeded:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  if (tightenRatchet) {
    const nextRatchet: RatchetFile = {
      updatedAt: new Date().toISOString(),
      maxAllowedByRule: zeroCounts(),
      maxAllowedByFile: {},
    };
    for (const rule of Object.keys(byRule) as RuleId[]) {
      nextRatchet.maxAllowedByRule[rule] = Math.min(ratchet.maxAllowedByRule[rule] ?? 0, byRule[rule]);
    }
    for (const [file, counts] of Object.entries(byFile)) {
      const nextFile = (nextRatchet.maxAllowedByFile[file] = zeroCounts());
      for (const rule of Object.keys(counts) as RuleId[]) {
        const prev = ratchet.maxAllowedByFile[file]?.[rule] ?? 0;
        nextFile[rule] = Math.min(prev, counts[rule]);
      }
    }
    fs.writeFileSync(RATCHET_PATH, JSON.stringify(nextRatchet, null, 2) + '\n', 'utf8');
    console.log(`[TIGHTENED] Ratchet ceilings lowered in ${RATCHET_PATH}`);
  }

  console.log('[PASS] Static invariants within ratchet limits.');
}

main();
