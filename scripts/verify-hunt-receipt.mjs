import fs from 'node:fs';
const r=JSON.parse(fs.readFileSync('out/hunt-receipt.json','utf8'));
if (r.status !== 'completed' || r.commit !== process.env.GITHUB_SHA ||
    r.runId !== process.env.GITHUB_RUN_ID || r.attempt !== process.env.GITHUB_RUN_ATTEMPT ||
    !Number.isInteger(r.boardsPolled) || r.boardsPolled <= 0 ||
    !Number.isInteger(r.boardsDeferred) || r.boardsDeferred < 0 ||
    r.boardsPolled + r.boardsDeferred !== r.boardsSelected || r.boardsSucceeded <= 0 ||
    r.boardsSucceeded + r.boardsFailed !== r.boardsPolled ||
    !fs.existsSync('out/matches.json') || (r.emailCount > 0 && !fs.existsSync('out/email.html'))) {
  throw new Error('Missing or invalid completion evidence: '+JSON.stringify(r));
}
console.log('Verified hunt completion: '+r.boardsPolled+' boards');
