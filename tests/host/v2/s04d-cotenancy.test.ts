import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:net';
import { BrokerClient } from '../../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../../src/embedding/broker/availability.js';
import { createBrokerProviders } from '../../../src/embedding/broker/provider.js';
import { installEmbeddingBrokerSlot, installSpaceBrokerSlot } from '../../../src/embedding/broker/realm-slot.js';
import { PROTOCOL_VERSION } from '../../../src/embedding/broker/protocol.js';
import { readToken, tokenBytes } from '../../../src/embedding/broker/failure-record.js';
import { registerSpaceContext } from '../../../src/embedding/space-query.js';
import { tagSpaceProvider, spaceHealth } from '../../../src/embedding/space-health.js';
import { registerCotenancyProbe } from '../../../src/host/v2/cotenancy-probe.js';
import { testInterpreterProof } from '../../fixtures/broker-interpreter-fixture.js';
import { fixture, start } from './p1-fixtures.js';
import { profile } from './s04d-profile.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { powerShell7, rootOf, skipWithout } from '../../fixtures/external-material.js';

const PWSH = powerShell7();

type Result = boolean | 'UNESTABLISHED';
const assertionKey = Symbol.for('acf.cotenancy.assert');
const realm = globalThis as any;
async function until(check: () => boolean) { const end=Date.now()+5000; while(!check()){if(Date.now()>end)throw new Error('Fixture did not become ready');await Bun.sleep(20);} }
function client(root: string) {
  const availability = new AvailabilitySeam();
  return new BrokerClient({runtimeDirectory:root,expectedProfile:profile,embeddingMode:'cpu_only',handshakeTimeoutMs:2000},
    {connect:endpoint=>new Promise((resolve,reject)=>{const socket=connect(endpoint);socket.once('connect',()=>resolve(socket as never));socket.once('error',reject);}),
      nowMs:Date.now,availability,pid:process.pid,startTime:'0'});
}
const embed = (broker: BrokerClient) => broker.embed({texts:['S04d synthetic query'],kind:'query',serviceClass:'foreground'});

test.skipIf(skipWithout(PWSH, import.meta.path, 'the S04d co-tenancy test (it runs the PowerShell 7 H4 checks)'))('S04d actual clients and slots survive reloads; replacement, duplicate, repair and Cleanup-close mutants fail', async () => {
  const root=createIsolatedTestDir('cp107-s04d-'+Bun.version+'-');
  writeFileSync(join(root,'test-root-owner.json'),JSON.stringify({owner:'Partner-GPT ses_e3d12643affeTNdEbO7dOyeM80',purpose:'model-free H4 witnesses',pid:process.pid}));
  const registry=new Map<string,Map<string,(stage:string)=>Promise<Result>>>(); realm[assertionKey]=registry;
  const keys=['dtd.sams.embedding-broker','dtd.sams.embedding-broker.spaces','dtd.sams.embedding-space-health','dtd.sams.embedding-space-providers','dtd.sams.embedding-space-contexts'];
  const symbols=[...keys.map(key=>Symbol.for(key)),...Object.getOwnPropertySymbols(realm).filter(key=>Symbol.keyFor(key)?.startsWith('dtd.sams.broker-interpreter.'))];
  const saved=new Map(symbols.map(key=>[key,Object.getOwnPropertyDescriptor(realm,key)]));
  for(const key of saved.keys())delete realm[key];
  const processes: ReturnType<typeof Bun.spawn>[]=[]; const clients:BrokerClient[]=[]; const activations:ReturnType<typeof start>[]=[];
  const result=async(world:ReturnType<typeof start>,stage='activated')=>registry.get('singleton')!.get(world.activation.owner)!(stage);
  const record=(control:string,value:Result,expected:Result)=>{console.log('S04D '+JSON.stringify({control,value,expected,root}));expect(value,control).toBe(expected);};
  try {
    for(const name of ['nomic','space','cold']) {
      const directory=join(root,name);mkdirSync(directory);
      const child=Bun.spawn([process.execPath,'--no-env-file',join(import.meta.dir,'s04d-fixture-broker.ts'),directory,'','3000',name==='cold'?'starting-once':'ready'],
        {env:{...process.env,BUN_OPTIONS:''},stdin:'ignore',stdout:'ignore',stderr:'ignore',detached:true});processes.push(child);
      await until(()=>existsSync(join(directory,'ready.json')));const broker=client(directory);clients.push(broker);
      const availability=new AvailabilitySeam();const providers=createBrokerProviders(broker,availability);
      const slot={schema:1 as const,protocolVersion:PROTOCOL_VERSION,runtimeDirectory:directory,expectedProfile:profile,
        options:{idleShutdownMs:300000,userAuthorizedGpu:undefined},composition:{client:broker,providers,runtimeDirectory:directory,binding:'cpu/q8' as const}};
      if(name==='nomic')installEmbeddingBrokerSlot(slot);else installSpaceBrokerSlot('s04d-'+name,slot);
      registerSpaceContext([providers.foreground,providers.background],{modelsRoot:join(root,'models')} as never);
      tagSpaceProvider(providers.foreground,'s04d-space');spaceHealth('s04d-space');
    }
    const f=fixture('s04d-state');mkdirSync(join(f.root,'project-b'));
    writeFileSync(join(f.root,'project-b','sams.json'),JSON.stringify({federation_root:false}));
    const a=start(f),b=start({...f,directory:join(f.root,'project-b')});activations.push(a,b);
    registerCotenancyProbe(a.activation,a.state,f.root);registerCotenancyProbe(b.activation,b.state,f.root);
    record('no-request-is-not-proof',await result(a),'UNESTABLISHED');
    const token=readToken(join(root,'nomic'));if(token.status!=='ok')throw new Error('Private token missing');
    const endpoint=JSON.parse(readFileSync(join(root,'nomic','ready.json'),'utf8')).endpoint;
    expect((await (clients[0] as any).probeForLiveness(endpoint,tokenBytes(token.record))).status).toBe('healthy');
    for(const broker of clients.slice(0,2))expect((await embed(broker))[0]).toBeInstanceOf(Float32Array);
    expect((await embed(clients[2]))[0]).toBeNull();
    expect(existsSync(join(root,'cold','starting-observed.json'))).toBe(true);
    record('starting-poll-is-not-duplicate',await result(a),'UNESTABLISHED');
    expect((await embed(clients[2]))[0]).toBeInstanceOf(Float32Array);
    expect(Object.getOwnPropertySymbols(realm).some(key=>Symbol.keyFor(key)?.startsWith('dtd.sams.broker-interpreter.'))).toBe(false);
    record('client-side-positive',await result(a),true);
    const slotKey=Symbol.for('dtd.sams.embedding-broker'),original=realm[slotKey];
    realm[slotKey]={...original};record('same-printed-slot-replacement',await result(a),false);realm[slotKey]=original;
    for(const key of keys.filter(key=>key!=='dtd.sams.embedding-broker')){
      const symbol=Symbol.for(key),original=realm[symbol];
      realm[symbol]=original instanceof Map?new Map(original):original instanceof WeakMap?new WeakMap():{...original};
      record('replace-'+key,await result(a),false);realm[symbol]=original;
    }
    const spaces=realm[Symbol.for('dtd.sams.embedding-broker.spaces')],space=spaces.get('s04d-space');
    spaces.set('s04d-space',{...space});record('replace-space-entry',await result(a),false);spaces.set('s04d-space',space);
    for(const key of ['dtd.sams.embedding-health.v1','dtd.sams.embedding-realm-guard.v1']){
      const symbol=Symbol.for(key),original=realm[symbol];realm[symbol]={...original};
      record('replace-'+key,await result(a),false);realm[symbol]=original;
    }
    await testInterpreterProof('s04d-optional-cache');record('optional-cache-created',await result(a),true);
    const interpreterKey=Object.getOwnPropertySymbols(realm).find(key=>Symbol.keyFor(key)?.startsWith('dtd.sams.broker-interpreter.'))!;
    const interpreter=realm[interpreterKey];realm[interpreterKey]={...interpreter};record('replace-interpreter-cache',await result(a),false);realm[interpreterKey]=interpreter;
    for(let i=0;i<4;i++){
      const old=activations.at(-2)!;await old.activation.cleanup();const replacement=start(f);activations.splice(activations.length-2,1,replacement);
      registerCotenancyProbe(replacement.activation,replacement.state,f.root);
      for(const broker of clients)expect((await embed(broker))[0]).not.toBeNull();
      record('reload-'+(i+1),await result(replacement,'reload-'+(i+1)),true);
    }
    for(const world of activations)await world.activation.cleanup();activations.length=0;
    const globalA=start(f),globalB=start({...f,directory:join(f.root,'project-b')});activations.push(globalA,globalB);
    for(const world of activations)registerCotenancyProbe(world.activation,world.state,f.root);
    for(const broker of clients)expect((await embed(broker))[0]).not.toBeNull();
    record('global-reload',await result(globalA,'global-reload'),true);
    await globalA.activation.cleanup();const idleReplacement=start(f);activations[0]=idleReplacement;
    registerCotenancyProbe(idleReplacement.activation,idleReplacement.state,f.root);
    for(const broker of clients)expect((await embed(broker))[0]).not.toBeNull();
    record('idle-eviction',await result(idleReplacement,'idle-eviction'),true);
    await until(()=>activations.every(world=>!!world.state.fileWatcher&&world.state.backgroundTasks?.size===0));
    const stage='s04d-component';
    for(const item of ['singleton','resources'])for(const callback of registry.get(item)!.values())await callback(stage);
    writeFileSync(join(root,'external-observations.jsonl'),readFileSync(join(f.root,'cp107-h4/observations.jsonl')));
    const snapshot=join(f.root,'s04d-snapshot.json');writeFileSync(snapshot,JSON.stringify({pid:process.pid,stage}));
    const sourceScript=join(import.meta.dir,'../../../scripts/v2/h4/check-specifics.ps1');
    const external=(script=sourceScript)=>{
      const child=Bun.spawnSync([rootOf(PWSH),'-NoProfile','-File',script,'-Home',f.root,'-Snapshot',snapshot],{stdout:'pipe',stderr:'pipe'});
      expect(child.exitCode).toBe(0);expect(child.stderr.toString()).toBe('');return child.stdout.toString().trim();
    };
    expect(external()).toBe('true');
    realm[slotKey]={...original};await result(a,stage);expect(external()).toBe('false');realm[slotKey]=original;
    await result(a,stage);expect(external()).toBe('true');
    // Reach the actual external native-argv classifier with one declared and one
    // confusable SAMS-shaped child. These are benign scripts, not extra brokers.
    const sidecar=join(f.root,'external-fixture'),entry=join(f.root,'candidate','src','embedding','broker','supervisor-main.ts');
    const runtime=join(f.root,'fixture-runtime'),flag=join(runtime,'stop.flag');
    mkdirSync(sidecar);mkdirSync(join(f.root,'candidate','src','embedding','broker'),{recursive:true});mkdirSync(runtime);
    writeFileSync(entry,"import {existsSync} from 'node:fs';import {join} from 'node:path';const root=process.argv[process.argv.indexOf('--runtime-dir')+1];while(!existsSync(join(root,'stop.flag')))await Bun.sleep(20);\n");
    const argv=['--conditions=browser',entry,'--runtime-dir',runtime,'--endpoint','\\\\.\\pipe\\sams-broker-'+('a'.repeat(32))+'-'+('b'.repeat(32)),
      '--worker-entry',join(f.root,'candidate','src','embedding','broker','worker.ts'),'--cache-root',join(f.root,'models'),
      '--build-identity','sams-nomic-ai/nomic-embed-text-v1.5-root1','--execution-provider','webgpu','--idle-shutdown-ms','300000'];
    const manifest=JSON.parse(readFileSync(join(import.meta.dir,'../../../scripts/v2/h4/sams-owner-manifest.json'),'utf8'));
    const declaredArgv=argv.map((arg,index)=>index===5?manifest.sanctionedDaemons[0].argv[5]:arg);
    manifest.sanctionedDaemons.push({name:'s04d-external-native-control',image:process.execPath,argv:declaredArgv,maxIdleMs:5000});
    writeFileSync(join(sidecar,'sams-owner-manifest.json'),JSON.stringify(manifest));writeFileSync(join(sidecar,'check-specifics.ps1'),readFileSync(sourceScript));
    for(const variant of ['declared','extra-argument','endpoint-newline']){
      const actualArgv=[...argv];if(variant==='endpoint-newline')actualArgv[5]+='\n';if(variant==='extra-argument')actualArgv.push('unsanctioned-extra');
      const child=Bun.spawn([process.execPath,...actualArgv],{env:{...process.env,BUN_OPTIONS:''},stdin:'ignore',stdout:'ignore',stderr:'ignore'});
      try{await Bun.sleep(50);expect(external(join(sidecar,'check-specifics.ps1')),variant).toBe(variant==='declared'?'true':'false');}
      finally{writeFileSync(flag,'stop own fixture');expect(await child.exited).toBe(0);unlinkSync(flag);}
    }
    // The unshared second client receives a real post-proof duplicate-PID close.
    const duplicate=client(join(root,'nomic'));clients.push(duplicate);expect((await embed(duplicate))[0]).toBeNull();
    record('second-unshared-client',await result(a),false);
    const ledger=join(f.root,'cp107-h4/observations.jsonl');
    writeFileSync(join(root,'observations.jsonl'),readFileSync(ledger));
    // Reset the harness registry for independent fault controls; a bad episode
    // deliberately cannot be erased within one walk.
    const factsSymbol=Object.getOwnPropertySymbols(registry).find(key=>Symbol.keyFor(key)==='dtd.sams.v2.cotenancy.facts')!;
    const facts=(registry as any)[factsSymbol];facts.brokerClients.delete(duplicate);
    const base=facts.brokerClients.get(clients[0]);
    const deps=(clients[0] as any).deps;deps.repairOverride=async()=>({status:'not_repaired',reason:'s04d-model-free-control'});
    await (clients[0] as any).runRepair({}, {status:'endpoint_unreachable'});delete deps.repairOverride;
    record('repair-witness',await result(a),false);base.repairs=0;
    record('reset-before-independent-close-control',await result(a),true);
    await clients[0].close();record('cleanup-closes-realm-client',await result(a,'disposed'),false);
  } finally {
    for(const world of activations)await world.activation.cleanup();
    delete realm[assertionKey];for(const broker of clients)await broker.close();
    for(const name of ['nomic','space','cold'])writeFileSync(join(root,name,'stop.flag'),'owned fixture stop');
    for(const child of processes)expect(await child.exited).toBe(0);
    for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(realm,key,descriptor);else delete realm[key];}
  }
},60_000);
