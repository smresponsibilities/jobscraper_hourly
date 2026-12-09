// Read-only exact process birth identity. Failure is unknown, not dead.
// Windows uses UTC creation ticks returned as a string (no JS precision loss).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function readProcessBirth(pid:number): string | undefined {
  if(!Number.isSafeInteger(pid)||pid<=0)return undefined;
  try {
    if(process.platform==='win32'){
      const script=`$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Write($p.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))`;
      const raw=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',timeout:4000,windowsHide:true}).trim();
      return /^\d{15,19}$/.test(raw)?'win:'+raw:undefined;
    }
    if(process.platform==='linux'){
      const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
      const stat=readFileSync('/proc/'+pid+'/stat','utf8');
      const fields=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/);
      const ticks=fields[19];
      return /^[a-f0-9-]{36}$/.test(boot)&&ticks&&/^\d+$/.test(ticks)?'linux:'+boot+':'+ticks:undefined;
    }
  }catch{}
  return undefined;
}
export type BirthStatus='same_process'|'pid_reused'|'pid_absent'|'unknown';
export function classifyProcessBirth(recorded:string|undefined,observed:string|undefined,absent:boolean):BirthStatus{
  if(absent)return observed===undefined?'pid_absent':'unknown';
  if(!recorded||!observed)return 'unknown';
  return recorded===observed?'same_process':'pid_reused';
}
export function observeProcessBirth(pid:number,recorded:string|undefined):BirthStatus{
  if(!Number.isSafeInteger(pid)||pid<=0)return 'unknown';
  try{process.kill(pid,0);}catch(error){
    return classifyProcessBirth(recorded,undefined,(error as NodeJS.ErrnoException).code==='ESRCH');
  }
  return classifyProcessBirth(recorded,readProcessBirth(pid),false);
}
