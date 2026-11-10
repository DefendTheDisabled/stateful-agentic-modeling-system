/** Capture focused test evidence outside the repository; no shell redirection. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freemem } from 'node:os';
const [out,selection='all']=process.argv.slice(2);
if(!['all','shell','1.4.2'].includes(selection))throw new Error('Expected all, shell or 1.4.2 runtime selection');
if(!out?.startsWith('C:\\ai-work\\testing\\_test-runs\\cp107-s04d-')||existsSync(out))throw new Error('Fresh private receipt root required');
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'test-root-owner.json'),JSON.stringify({owner:'Partner-GPT ses_e3d12643affeTNdEbO7dOyeM80',purpose:'S04d bounded test receipts',pid:process.pid}));
const results=[];
let blocked=false;
const runtimes=selection==='shell'?['bun']:selection==='1.4.2'?['C:\\ai-work\\testing\\runtime\\bun-1.4.2\\bun.exe']:['bun','C:\\ai-work\\testing\\runtime\\bun-1.4.2\\bun.exe'];
for(const bun of runtimes){
  for(const selector of ['tests/host/v2/s04d-cotenancy.test.ts','tests/host/v2/s04d-manifest.test.ts','tests/host/v2/p1-cotenancy.test.ts']){
    const freePhysicalGiB=freemem()/1024**3;
    if(freePhysicalGiB<12){blocked=true;writeFileSync(join(out,'capacity-block.json'),JSON.stringify({freePhysicalGiB,minimum:12,bun,selector}));break;}
    const command=[bun,'--no-env-file','tests/isolation/supervisor.ts',selector];
    const child=Bun.spawn(command,{cwd:process.cwd(),stdin:'ignore',stdout:'pipe',stderr:'pipe'});
    const [code,stdout,stderr]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    const result={command,code,stdout,stderr,freePhysicalGiB};results.push(result);writeFileSync(join(out,'checks.json'),JSON.stringify({results},null,2)+'\n');
    console.log(JSON.stringify({command,code,summary:stderr.split(/\r?\n/).filter(line=>/^(?:\s*\d+ (?:pass|fail)\s*$|Ran \d+)/.test(line))}));
    if(code!==0)break;
  }
  if(blocked||results.at(-1)?.code!==0)break;
}
process.exitCode=!blocked&&results.length===3*runtimes.length&&results.every(result=>result.code===0&&/Ran \d+ tests? across/.test(result.stderr))?0:1;
