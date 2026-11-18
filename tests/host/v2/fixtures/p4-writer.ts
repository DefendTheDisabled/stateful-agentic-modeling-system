import { workerData, parentPort } from 'node:worker_threads';
import { Database } from 'bun:sqlite';
const db=new Database(workerData.file);db.exec('PRAGMA busy_timeout=2000');
try {
  const query=db.query('INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES (?,\'root\',\'user\',?,?,?,?)');
  for(let i=0;i<80;i++){query.run(`msg_${i}`,i,i,i,JSON.stringify({text:`row ${i}`}));await Bun.sleep(1);}
  parentPort!.postMessage(80);
} finally {db.close();parentPort!.close();}
