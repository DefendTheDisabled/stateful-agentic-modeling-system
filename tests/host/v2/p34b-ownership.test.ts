/** CP-stm-107 P34b: persisted verdicts on production hook/projection paths. */
import { expect, test, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWorld } from './p3-start-fixtures.js';
import { start, user } from './p3-fixtures.js';
import { startOwnership, CROSS_SESSION_START } from '../../../src/host/v2/start-ownership.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { pendingStartKey } from '../../../src/host/v2/pending-start.js';
import { getCurrentIsolationRoot } from '../../isolation/harness.js';

const meta = (db: Database, key: string) => db.query('SELECT 1 FROM project_meta WHERE key=?').get(key);
function scans(db: Database) {
  let count = 0; const query = db.query.bind(db);
  const spy = spyOn(db, 'query').mockImplementation((sql: string) => { if (sql === CROSS_SESSION_START) count++; return query(sql); });
  return { count: () => count, restore: () => spy.mockRestore() };
}

for (const sessions of [10000, 40000]) test(`P34b moved three foreign starts: scan once/key at S=${sessions}, zero after restart`, async () => {
  const f = await startWorld('allow', { changes: true }); let cold: Activation | undefined, reopened: Database | undefined;
  try {
    const insert = f.db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,notice_key) VALUES (?,1,'f','initial',?)`);
    f.db.transaction(() => { for (let i=0;i<sessions;i++) insert.run(`ses_log_${i}`,`start:1:old-${i}`); })();
    const keys = ['start:1000:foreign-a','start:2000:foreign-b','start:3000:foreign-c'];
    f.host.messageRows.set('ses_root', [...keys.map((key,i) => ({seq:i+1,message:start(`msg_foreign_${i}`,key)})),{seq:4,message:user('msg_task')}]);
    const spy = scans(f.db); await f.prepare(); expect(spy.count()).toBe(3);
    for (let i=0;i<3;i++) { await f.prepare(); await f.admit(); }
    expect(spy.count()).toBe(3); for (const key of keys) expect(meta(f.db,'v2.start_foreign:'+key)).not.toBeNull();
    spy.restore(); await f.activation.cleanup();
    const file = join(getCurrentIsolationRoot(),`p34b-${sessions}.db`); writeFileSync(file,f.db.serialize()); reopened = new Database(file);
    const manager = new SessionManager(); manager.getOrCreateSession(reopened,'ses_root',f.state.projectPath).context.samsSessionStartupCompleted = true;
    cold = new Activation('p34b-restart'); const state = {...f.state,db:reopened,sessionManager:manager,
      systemInstructionHandler:new SystemInstructionHandler(reopened,f.state.resolvedConfig),
      messageHandler:new MessageHandler({db:reopened,sessionManager:manager,embeddingProvider:null,projectPath:f.state.projectPath,resolvedConfig:f.state.resolvedConfig})};
    await registerWork(f.host,cold,state); const after = scans(reopened);
    await f.prepare(); await f.admit(); expect(after.count()).toBe(0);
    // Confusable cold-path control: prove the zero wasn't an early return before owns().
    reopened.query('DELETE FROM project_meta WHERE key=?').run('v2.start_foreign:'+keys[0]);
    await f.prepare(); expect(after.count()).toBe(1); await f.prepare(); expect(after.count()).toBe(1); after.restore();
  } finally { await cold?.cleanup(); reopened?.close(); await f.close(); }
});

test('P34b positive cross-session verdict backfills owner and survives loss of its log source', async () => {
  const f = await startWorld(); try {
    const key='start:1:inherited'; f.db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,notice_key) VALUES ('ses_parent',1,'f','initial',?)`).run(key);
    const owner=startOwnership(f.db,f.state.projectPath), spy=scans(f.db);
    expect(owner.owns('ses_child',key)).toBe(true); expect(spy.count()).toBe(1); expect(meta(f.db,'v2.start_owner:'+key)).not.toBeNull();
    f.db.exec('DELETE FROM injection_log'); expect(startOwnership(f.db,f.state.projectPath).owns('ses_child',key)).toBe(true);
    expect(spy.count()).toBe(1); spy.restore();
  } finally { await f.close(); }
});

test('P34b in-session evidence then owner outrank foreign; admission clears the negative verdict', async () => {
  const f=await startWorld(); try {
    const key='start:1:formerly-foreign', owner=startOwnership(f.db,f.state.projectPath);
    expect(owner.owns('ses_root',key)).toBe(false);
    f.db.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run('v2.start_owner:'+key,'fixture');
    expect(owner.owns('ses_root',key)).toBe(true); // both present: owner wins
    f.db.query('DELETE FROM project_meta WHERE key=?').run('v2.start_owner:'+key);
    f.db.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run(pendingStartKey('ses_root'),JSON.stringify({key}));
    expect(owner.owns('ses_root',key)).toBe(true); // in-session pending wins over foreign
    f.db.query('DELETE FROM project_meta WHERE key=?').run(pendingStartKey('ses_root'));
    f.db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,notice_key) VALUES ('ses_root',1,'f','initial',?)`).run(key);
    expect(owner.owns('ses_root',key)).toBe(true); f.db.exec('DELETE FROM injection_log');
    owner.record(key); expect(meta(f.db,'v2.start_foreign:'+key)).toBeNull(); expect(owner.owns('ses_root',key)).toBe(true);
  } finally { await f.close(); }
});

for (const positive of [false,true]) test(`P34b ${positive?'positive':'negative'} cache-write failure keeps scan answer and logs without escaping the hook`, async () => {
  const f=await startWorld(); try {
    const key='start:1:write-failure', reports: string[]=[];
    if(positive) f.db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,notice_key) VALUES ('ses_parent',1,'f','initial',?)`).run(key);
    f.db.exec(`CREATE TRIGGER refuse_verdict BEFORE INSERT ON project_meta WHEN NEW.key LIKE 'v2.start_%' BEGIN SELECT RAISE(FAIL,'cache denied'); END`);
    const owner=startOwnership(f.db,f.state.projectPath,(kind) => {reports.push(kind); throw new Error('observer failed');});
    let answer: boolean | undefined; expect(() => { answer=owner.owns('ses_root',key); }).not.toThrow();
    expect(answer).toBe(positive); expect(reports).toEqual(['start-ownership:cache']);
    f.host.messageRows.set('ses_root',[{seq:1,message:start('msg_foreign',key)}]);
    const logged=spyOn(f.activation,'record');
    const entry=await f.work.history.enter('ses_root',{storeOnly:true});
    expect(entry.deps.readHistory!('ses_root',[])).toMatchObject({status:'available',storedSnapshot:{presence:{present:positive}}});
    expect(logged).toHaveBeenCalledWith('work-failed',expect.objectContaining({kind:'start-ownership:cache'})); logged.mockRestore();
  } finally { await f.close(); }
});

test('P34b session.created fixture follows production delegation guards and records child identity', async () => {
  const f=await startWorld(); try {
    const event={...f.event('session.created','ses_new'),data:{sessionID:'ses_new',parentID:'ses_root',agent:'state-manager',
      location:f.host.location,projectID:'fixture',slug:'new',version:'1'}} as const;
    f.state.resolvedConfig.hook_enabled=false; await f.events.handle(event); expect(f.manager.getSession('ses_new')).toBeUndefined();
    f.state.resolvedConfig.hook_enabled=true; await f.events.handle(event);
    expect(f.manager.getSession('ses_new')).toBeDefined();
    expect(f.manager.getSession('ses_new')!.agent_name).toBe('state-manager');
    expect(f.manager.getSessionTree().get('ses_new')!.parentSessionId).toBe('ses_root');
  } finally { await f.close(); }
});
