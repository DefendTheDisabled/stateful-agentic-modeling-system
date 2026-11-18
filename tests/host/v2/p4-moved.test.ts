import { expect, test, spyOn } from 'bun:test';
import type { SessionEvent } from '@sams/opencode-v2';
import { startWorld } from './p3-start-fixtures.js';
import { startOwnership } from '../../../src/host/v2/start-ownership.js';
import { createHookHistory } from '../../../src/host/v2/history.js';
import { pendingStartKey } from '../../../src/host/v2/pending-start.js';

for (const adopted of [true,false]) test(`F9 moved ${adopted?'adopted':'minimal'} start belongs to the destination only when its OWN DB recorded it`, async () => {
  const source=await startWorld('allow',{directory:'C:/source',...(!adopted?{status:'not_started'}:{})});
  const destination=await startWorld('allow',{directory:'C:/destination',...(!adopted?{status:'not_started'}:{})});
  try {
    await source.admit(); await source.prepare();
    const sourceKey=(source.starts()[0].message.metadata!.stored_notice as {key:string}).key;
    const priorLog=source.logs();
    destination.edit();
    destination.host.messageRows.set('ses_root',structuredClone(source.host.messageRows.get('ses_root')!));
    for(const host of [source.host,destination.host]) host.sessions.set('ses_root',{id:'ses_root',agent:'ordinary-agent',location:{directory:'C:/destination'}});
     const local = createHookHistory(destination.host.session, undefined, startOwnership(destination.db,'C:/destination'));
     const read = (entry: Awaited<ReturnType<typeof local.enter>>, sid = 'ses_root') => entry.deps.readHistory!(sid, [], {storeOnly:true});
     expect(read(await local.enter('ses_root',{storeOnly:true}))).toMatchObject({status:'available',storedSnapshot:{presence:{present:false}}});
    const event={...source.event('session.moved'),data:{sessionID:'ses_root',location:{directory:'C:/destination'},projectID:'destination'}} as SessionEvent;
    const sourceStore=spyOn(source.host.session,'synthetic');
    await source.events.handle(event); expect(sourceStore).not.toHaveBeenCalled();
    await destination.events.handle(event);
    expect(destination.host.waiting.get('ses_root')??[]).toHaveLength(1);
    const own=destination.host.waiting.get('ses_root')![0];
    expect((own.payload.metadata!.stored_notice as {key:string}).key).not.toBe(sourceKey);
    if(adopted) expect(own.payload.text).toContain('Changed authentication rule.');
    destination.host.promoteSynthetics('ses_root');
    await destination.prepare(); await destination.prepare();
    expect(destination.starts()).toHaveLength(2); // source retained verbatim; one OWN destination start
    expect(destination.host.waiting.get('ses_root')??[]).toHaveLength(0);
    expect(source.logs()).toEqual(priorLog);
     const cold=createHookHistory(destination.host.session, undefined, startOwnership(destination.db,'C:/destination'));
     const entry=await cold.enter('ses_root',{storeOnly:true});
     if(adopted) expect(read(entry)).toMatchObject({status:'available',storedSnapshot:{presence:{present:true}}});
     else expect(entry.minimalStartPresent).toBe(true);
    sourceStore.mockRestore();
  } finally {await source.close();await destination.close();}
});

for(const admission of [true,false]) test(`F9 failed ownership persistence refuses ${admission?'admission attachment':'event-first enqueue'} BEFORE Core can queue it`,async()=>{
  const f=await startWorld();
  try{
    f.db.exec(`CREATE TRIGGER refuse_start_owner BEFORE INSERT ON project_meta
      WHEN NEW.key LIKE 'v2.start_owner:%' BEGIN SELECT RAISE(FAIL,'owned provenance write failed'); END`);
    if(admission)expect((await f.admit('ses_root',false)).notices).toEqual([]);
    else await f.prepare('ses_root',false);
    expect(f.host.waiting.get('ses_root')??[]).toHaveLength(0);
    expect(f.starts()).toHaveLength(0);
    f.db.exec('DROP TRIGGER refuse_start_owner');
    await f.prepare();await f.prepare();
    expect(f.starts()).toHaveLength(1);
  }finally{await f.close();}
});

test('F9 malformed pending provenance is not ownership and does not prevent ordinary pending validation/recovery',async()=>{
  const f=await startWorld();
  try{
    f.host.messageRows.set('ses_root',[{seq:0,message:{id:'msg_foreign',type:'synthetic',text:'foreign project state',time:{created:1},
      metadata:{stored_notice:{producer:'sams',key:'start:100:foreign',kind:'context'}}}}]);
    f.db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(pendingStartKey('ses_root'),'not json');
     const source=createHookHistory(f.host.session, undefined, startOwnership(f.db,f.state.projectPath));
     expect((await source.enter('ses_root',{storeOnly:true})).deps.readHistory!('ses_root',[]).status).toBe('available');
    await f.prepare();await f.prepare();
    expect(f.starts()).toHaveLength(2); // retained foreign + exactly one own selected start
    expect(f.db.query('SELECT value FROM project_meta WHERE key=?').get(pendingStartKey('ses_root'))).toBeNull();
  }finally{await f.close();}
});

test('F9 provenance-read failure is unavailable, not foreign/absent; same-project fork keys remain recognized', async () => {
  const f=await startWorld();
  try {
    await f.admit();await f.prepare();
    f.add('ses_fork','ordinary-agent');
    f.host.messageRows.set('ses_fork',structuredClone(f.host.messageRows.get('ses_root')!));
     const local=createHookHistory(f.host.session, undefined, startOwnership(f.db,f.state.projectPath));
     expect((await local.enter('ses_fork',{storeOnly:true})).deps.readHistory!('ses_fork',[])).toMatchObject({status:'available',storedSnapshot:{presence:{present:true}}});
    f.db.exec('DROP TABLE project_meta');
     expect((await local.enter('ses_fork',{storeOnly:true})).deps.readHistory!('ses_fork',[]).status).toBe('unavailable');
  } finally {await f.close();}
});
