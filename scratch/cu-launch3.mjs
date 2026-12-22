// scratch/cu-launch3.mjs — launch Chrome with CDP 9333 on an isolated profile. Usage: node scratch/cu-launch3.mjs <startUrl> <profileName>
import { spawn } from 'node:child_process';
import http from 'node:http';

const URL_START = process.argv[2] || 'about:blank';
const PROFILE = process.argv[3] || 'cu-profile-h1';
const USER_DIR = 'D:\\computerusemcp\\' + PROFILE;
const PORT = 9333;

const args = [
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DIR}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-session-crashed-bubble',
  '--restore-last-session=false',
  URL_START,
];

const child = spawn('chrome', args, { detached: true, stdio: 'ignore', shell: true });
child.unref();
console.log('launched chrome pid=' + child.pid + ' profile=' + USER_DIR);

// wait for CDP to come up
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 800));
  try {
    const up = await new Promise((resolve) => {
      http.get(`http://127.0.0.1:${PORT}/json/version`, (res) => { res.resume(); resolve(true); }).on('error', () => resolve(false));
    });
    if (up) { console.log('CDP_UP'); process.exit(0); }
  } catch {}
}
console.log('CDP_TIMEOUT');
