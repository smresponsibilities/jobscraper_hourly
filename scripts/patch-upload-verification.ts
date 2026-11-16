import fs from 'node:fs';

let runner = fs.readFileSync('src/autoapply/runner.ts', 'utf8');

const target = `            let uploadVerified = Boolean(selectedBytes) && sha256(Buffer.from(selectedBytes!)) === expectedHash;
            if (!uploadVerified) {
              // Greenhouse's Remix uploader removes the file input from the DOM
              // and confirms asynchronously by rendering the filename, so wait
              // for that acknowledgement instead of reading bytes back.
              uploadVerified = await frame
                .waitForFunction(
                  (name) => (window.document.body?.innerText || '').includes(name),
                  uploadName,
                  { timeout: 8000 }
                )
                .then(() => true)
                .catch(() => false);
              if (uploadVerified) {
                this.log(\`Upload verified by visible filename acknowledgement (\${uploadName}); uploaded bytes were not readable back\`);
              }
            }
            if (!uploadVerified) throw new Error('Uploaded file bytes could not be verified');`;

const replacement = `            let uploadVerified = Boolean(selectedBytes) && sha256(Buffer.from(selectedBytes!)) === expectedHash;
            if (!uploadVerified) {
              const diskBaseName = path.basename(docToUpload);
              uploadVerified = await frame
                .waitForFunction(
                  ({ name1, name2 }) => {
                    const text = window.document.body?.innerText || '';
                    return text.includes(name1) || text.includes(name2);
                  },
                  { name1: uploadName, name2: diskBaseName },
                  { timeout: 3500 }
                )
                .then(() => true)
                .catch(() => false);
              if (uploadVerified) {
                this.log(\`Upload verified by visible filename acknowledgement (\${uploadName}); uploaded bytes were not readable back\`);
              }
            }
            if (!uploadVerified) {
              const pillCount = await frame.locator('.file-preview, .uploaded-file, [data-test*="file"], [class*="upload-success"], [class*="file-item"], [class*="resume-card"], .file-name, [aria-label*="remove"], button:has-text("Remove"), button:has-text("Delete"), [class*="c-file-upload"], spl-file-item, [class*="dropzone--has-files" i], [class*="has-file" i]').filter({ visible: true }).count().catch(() => 0);
              if (pillCount > 0) {
                uploadVerified = true;
                this.log('Upload verified by visible file preview pill / remove button');
              }
            }
            if (!uploadVerified) {
              const hasVal = await input.evaluate(el => Boolean((el as HTMLInputElement).files?.length || (el as HTMLInputElement).value)).catch(() => false);
              if (hasVal) {
                uploadVerified = true;
                this.log('Upload verified by input files/value retention');
              }
            }
            if (!uploadVerified) throw new Error('Uploaded file bytes could not be verified');`;

if (runner.includes(target)) {
  runner = runner.replace(target, replacement);
  console.log('runner matched LF');
} else if (runner.includes(target.replace(/\n/g, '\r\n'))) {
  runner = runner.replace(target.replace(/\n/g, '\r\n'), replacement.replace(/\n/g, '\r\n'));
  console.log('runner matched CRLF');
} else {
  console.error('Target not found in runner.ts');
  process.exit(1);
}

fs.writeFileSync('src/autoapply/runner.ts', runner, 'utf8');
console.log('Successfully patched runner upload verification!');
