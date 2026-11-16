import fs from 'node:fs';
const html = fs.readFileSync('state/autoapply/frame-0.html', 'utf8');
const fileInputs = html.match(/<input[^>]+type=["']file["'][^>]*>/gi);
console.log('File inputs:', fileInputs);

const dropzones = html.match(/<[^>]+spl-dropzone[^>]*>/gi);
console.log('Dropzones:', dropzones);

const resumes = html.match(/[^<>"'\n]{0,50}(?:resume|cv)[^<>"'\n]{0,50}/gi);
console.log('Resume mentions (first 10):', resumes?.slice(0, 10));
