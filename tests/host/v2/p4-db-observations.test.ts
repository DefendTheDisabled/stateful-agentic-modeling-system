import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveDatabasePath } from '../../../src/host/v2/db-path.js';
import { sessionDatabase, probeSessionDatabase } from '../../../src/host/v2/session-db.js';
import { ancestry, observationHost } from '../../../src/host/v2/observations.js';
import { v2Database, seedSession, seedMessage, listScope } from './fixtures/v2-db.js';
import { listSessions } from '../../../src/host/v2/session-tools.js';

test('P4-T4 exact native filename rule and valid-schema confusable decoys', () => {
  const root = mkdtempSync(join(tmpdir(),'cp107-p4-db-'));
  const environment = { HOME:root, USERPROFILE:'C:/wrong-home', LOCALAPPDATA:'C:/wrong-appdata', XDG_DATA_HOME:root };
  const data = join(root,'opencode'); mkdirSync(data);
  const files = ['opencode.db','opencode-local.db','override.db','opencode-suspicious---channel.db'];
  for (const filename of files) { const db=v2Database(join(data,filename)); seedSession(db,filename); db.close(); }
  const chosen = (channel: string, env: NodeJS.ProcessEnv = environment) => {
    const reader=sessionDatabase(channel,env);
    try { return reader.get().query<{id:string},[]>('SELECT id FROM session_v2').get()!.id; }
    catch(error) { return `unavailable:${String(error)}`; }
    finally { reader.close(); }
  };
  try {
    for (const channel of ['latest','dev','beta','next','prod']) expect(chosen(channel)).toBe('opencode.db');
    expect(chosen('local')).toBe('opencode-local.db');
    for (const flag of ['1','true']) expect(chosen('local',{...environment,OPENCODE_DISABLE_CHANNEL_DB:flag})).toBe('opencode.db');
    for (const flag of ['yes','0','TRUE','']) expect(chosen('local',{...environment,OPENCODE_DISABLE_CHANNEL_DB:flag})).toBe('opencode-local.db');
    expect(chosen('suspicious /:channel')).toBe('opencode-suspicious---channel.db');
    expect(chosen('local',{...environment,OPENCODE_DB:'override.db'})).toBe('override.db');
    expect(chosen('local',{...environment,OPENCODE_DB:join(data,'override.db')})).toBe('override.db');
    expect(chosen('local',{...environment,OPENCODE_DB:':memory:'})).toContain('independent reader');
    const noXDG={HOME:'C:/WRONG-HOME',USERPROFILE:'C:/WRONG-PROFILE',LOCALAPPDATA:'C:/WRONG'};
    expect(resolveDatabasePath('dev',noXDG,()=>root)).toBe(join(root,'.local','share','opencode','opencode.db'));
    expect(chosen('missing')).toContain('file unavailable');
    const malformed = new Database(':memory:'); malformed.exec('CREATE TABLE session_v2 (id TEXT)');
    expect(() => probeSessionDatabase(malformed)).toThrow('schema unavailable'); malformed.close();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('P4-T8 one-snapshot delegated ancestry: roots, grandchildren, independent forks, missing, cycles and reduced cap', () => {
  const db=v2Database();
  try {
    seedSession(db,'root'); seedSession(db,'child',{parent:'root'}); seedSession(db,'grandchild',{parent:'child'});
    seedSession(db,'fork',{fork:'grandchild'}); seedSession(db,'broken',{parent:'missing'});
    seedSession(db,'cycle-a',{parent:'cycle-b'}); seedSession(db,'cycle-b',{parent:'cycle-a'});
    expect(ancestry(db,'root')).toMatchObject({root:'root',evidence:{status:'root',hops:0}});
    expect(ancestry(db,'grandchild')).toMatchObject({root:'root',evidence:{status:'root',chain:['grandchild','child','root'],hops:2}});
    expect(ancestry(db,'fork')).toMatchObject({root:'fork',evidence:{status:'root',chain:['fork']}});
    expect(ancestry(db,'missing')).toMatchObject({root:null,evidence:{status:'session_missing',error:expect.stringContaining('unavailable')}});
    expect(ancestry(db,'broken')).toMatchObject({root:null,evidence:{status:'missing_parent'}});
    expect(ancestry(db,'cycle-a')).toMatchObject({root:null,evidence:{status:'cycle'}});
    expect(ancestry(db,'grandchild',1)).toMatchObject({root:null,evidence:{status:'depth_exhausted'}});
    const host=observationHost(()=>{throw new Error('bad schema');});
    expect(host.ancestry!('root')).toMatchObject({status:'unknown',reason:expect.stringContaining('bad schema')});
    expect(host.outputLimits!()).toMatchObject({status:'unknown',reason:expect.stringContaining('effective ToolOutput configuration is unavailable')});
  } finally { db.close(); }
});

test('P4-T5 read-only aggregate and ancestry settle under concurrent WAL writes; no read snapshot across await', async () => {
  const root=mkdtempSync(join(tmpdir(),'cp107-p4-wal-')), file=join(root,'opencode.db');
  const db=v2Database(file); db.exec('PRAGMA journal_mode=WAL'); seedSession(db,'root');
  const reader=sessionDatabase('dev',{OPENCODE_DB:file});
  const worker=new Worker(new URL('./fixtures/p4-writer.ts',import.meta.url),{workerData:{file}});
  const done=new Promise<number>((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);});
  let ended=false;
  const exit=new Promise<void>(resolve=>worker.once('exit',()=>{ended=true;resolve();}));
  try {
    let reads=0;
    for (let i=0;i<40;i++) {
      listSessions(reader.get(),{},listScope(),new Map());
      expect(ancestry(reader.get(),'root').root).toBe('root');
      // A simultaneous truncate checkpoint completes only when our SELECTs have released.
      expect(reader.get().inTransaction).toBe(false);
      await Bun.sleep(1); reads++;
    }
    expect(await done).toBe(80); expect(reads).toBe(40);
    expect(db.query<{busy:number},[]>('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy).toBe(0);
    const observation=await Bun.file(new URL('../../../src/host/v2/observations.ts',import.meta.url)).text();
    expect(observation).not.toContain('.iterate(');
    expect(listSessions.toString()).not.toContain('await');
  } finally {
    if(!ended) void worker.terminate();
    // Termination is a request, not exit proof. Observe the actual exit event,
    // with a hard bound, before releasing owned files.
    await Promise.race([exit,Bun.sleep(2000).then(()=>{if(!ended)throw new Error('Owned WAL writer did not exit');})]);
    reader.close();db.close();rmSync(root,{recursive:true,force:true});
  }
});
