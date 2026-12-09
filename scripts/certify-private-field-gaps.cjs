// Run the genuine frozen replay locally. Only validated aggregate JSON leaves the subprocess.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { validateEvidence } = require('./verify-private-field-gap-evidence.cjs');

function corpusDigest(file, baseline) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024 * 1024) throw Error('Invalid corpus file');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest !== baseline.sourceSha256) throw Error('Frozen corpus mismatch');
  return digest;
}

function extractEvidence(stdout, baseline, commit) {
  const lines = stdout.trim().split(/\r?\n/);
  // Permit unrelated dependency diagnostics, but never forward them.
  const candidates = lines.filter(line => line.startsWith('{') && line.includes('"kind":"private-frozen-field-gap-replay"'));
  if (candidates.length !== 1) throw Error('Missing or duplicate evidence');
  const report = JSON.parse(candidates[0]);
  validateEvidence(report, baseline, commit);
  return report;
}

function certify(corpus, output, root = path.resolve(__dirname, '..')) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim();
  const clean = () => {
    if (git(['status','--porcelain','--untracked-files=normal'])) throw Error('Clean checkout required');
    return git(['rev-parse','HEAD']);
  };
  const commit = clean();
  const baseline = JSON.parse(fs.readFileSync(path.join(root,'tests/baselines/field-gaps.baseline.json'),'utf8'));
  const source = path.resolve(corpus), destination = path.resolve(output);
  if (source === destination || fs.existsSync(destination)) throw Error('Output must be a new file');
  // Do not place evidence in the tracked checkout. Raw corpus remains local.
  const relative = path.relative(root,destination);
  if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) throw Error('Output must be outside checkout');
  corpusDigest(source,baseline);
  const run = spawnSync(process.execPath,['--import','tsx','scripts/replay-field-gaps.ts','--private-evidence','--min-rate=91'],{
    cwd:root,env:{...process.env,FIELD_GAPS_PATH:source},encoding:'utf8',timeout:120000,maxBuffer:1024*1024,windowsHide:true
  });
  if (run.error || run.status !== 0 || typeof run.stdout !== 'string') throw Error('Private replay failed');
  const report = extractEvidence(run.stdout,baseline,commit);
  if (clean() !== commit) throw Error('Checkout changed');
  corpusDigest(source,baseline);
  fs.writeFileSync(destination,JSON.stringify(report,null,2)+'\n',{flag:'wx',flush:true,mode:0o600});
  return validateEvidence(report,baseline,commit);
}
module.exports={corpusDigest,extractEvidence,certify};
if(require.main===module){
  try{
    if(process.argv.length!==4)throw Error('Specify frozen corpus and new external evidence file');
    console.log(JSON.stringify(certify(process.argv[2],process.argv[3])));
  }catch{
    console.error('Private gate not certified. Check clean HEAD, frozen corpus, dependencies and replay locally. No raw logs or corpus uploaded.');
    process.exitCode=1;
  }
}
