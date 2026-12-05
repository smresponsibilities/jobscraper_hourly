import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resumeEdition, selectVerifiedResume, verifyResumePair } from './verified-edition.js';

test('job title and posting select a verified role, unknown selects master', () => {
  for (const [title, jd, role] of [
    ['Data Engineer','','DATA_ENGINEERING'], ['Android Engineer','Kotlin','ANDROID'],
    ['Backend Engineer','Java Spring Boot','BACKEND_DISTRIBUTED'], ['Frontend Engineer','React','FULLSTACK_REACT'],
    ['Platform Engineer','Kubernetes','DEVOPS_CLOUD_PLATFORM'], ['ML Engineer','XGBoost','AI_ML_SYSTEMS'],
    ['Embedded Engineer','C99','SYSTEMS_LOWLEVEL'], ['Software Engineer','','GENERAL_SWE'], ['','','MASTER'],
  ]) assert.equal(path.basename(selectVerifiedResume(title!,jd!)), role+'.pdf');
});
test('modified role pair falls back to master; corrupt master prevents submission', () => {
  const dir = mkdtempSync(path.join(tmpdir(),'resume-quality-'));
  try {
    for (const name of ['verified.json','MASTER.pdf','MASTER.docx','ANDROID.pdf','ANDROID.docx'])
      copyFileSync(path.join(resumeEdition,name),path.join(dir,name));
    writeFileSync(path.join(dir,'ANDROID.docx'),'bad upload');
    assert.equal(path.basename(selectVerifiedResume('Android Engineer','',dir)),'MASTER.pdf');
    writeFileSync(path.join(dir,'MASTER.pdf'),'%PDF-truncated');
    assert.equal(verifyResumePair(path.join(dir,'MASTER.pdf'),dir),false);
    assert.throws(()=>selectVerifiedResume('Android Engineer','',dir),/No verified/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
