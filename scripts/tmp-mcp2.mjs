import { spawn } from 'node:child_process';
const p = spawn(process.execPath, ['D:/computerusemcp/bin/computer-use-mcp.js'], { stdio: ['pipe','pipe','inherit'] });
let buf=''; const pend=new Map(); let id=1;
p.stdout.on('data', c => { buf+=c.toString(); let i; while ((i=buf.indexOf('\n'))>=0){ const l=buf.slice(0,i).trim(); buf=buf.slice(i+1); if(!l) continue; try{ const m=JSON.parse(l); if(m.id!==undefined&&pend.has(m.id)){ pend.get(m.id)(m.result); pend.delete(m.id);} }catch{} } });
const call=(method,params={})=>new Promise((res,rej)=>{ const i=id++; pend.set(i,{resolve:res,reject:rej}); p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method,params})+'\n'); setTimeout(()=>rej(new Error('timeout '+method)),45000); });
try{
 await call('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'t',version:'1'}});
 await call('tools/call',{name:'launch_app',arguments:{app:'notepad.exe'}});
 await new Promise(r=>setTimeout(r,2500));
 const w=await call('tools/call',{name:'list_windows',arguments:{}});
 const list=JSON.parse(w.content[0].text);
 const np=list.find(x=>/notepad/i.test(x.app||'')||/notepad/i.test(x.title||''));
 console.log('notepad window:',np?np.id+' | '+np.title:'NOT FOUND');
 if(np){ const st=await call('tools/call',{name:'get_window_state',arguments:{window_id:np.id,include_screenshot:true,include_text:false}}); const img=(st.content||[]).find(c=>c.type==='image'); console.log('screenshot:',img?('ok '+(img.data.length/1024).toFixed(0)+'KB'):'none'); }
}catch(e){console.log('ERR',e.message)}
p.kill(); process.exit(0);
