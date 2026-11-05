import { writeSync } from 'node:fs';
import { join } from 'node:path';
const child = Bun.spawn(['/usr/bin/python3', join(import.meta.dir, 'cp121-exec-target.py'), 'hold'],
  { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
for await (const bytes of child.stdout) writeSync(1, bytes);
await child.exited;
