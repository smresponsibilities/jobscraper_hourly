import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
// Launch the manual Chrome detached with CDP. Profile lives OUTSIDE the repo so
// the watchdog janitor (kills root browser trees on pipeline-owned profiles with
// no live owner node) never reaps it: D:\computerusemcp\manual-cu-profile.
const PROFILE = 'D:\\computerusemcp\\manual-cu-profile';
fs.mkdirSync(PROFILE, { recursive: true });
const url = process.argv[2] || 'about:blank';
const child = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
   '--remote-debugging-port=9333', '--window-size=1400,950', '--force-device-scale-factor=1', url],
  { detached: true, stdio: 'ignore' });
child.unref();
console.log('launched chrome pid=' + child.pid + ' profile=' + PROFILE);
