import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Diagnostic } from './settlement.js';

/** Content-free, activation-owned diagnostics; no process-wide logger mutation. */
export function debugSink(configRoot: string, enabled: boolean): Diagnostic {
  const directory = join(configRoot, 'logs', 'sams', 'v2');
  return (event, detail) => {
    if (!enabled) return;
    try {
      mkdirSync(directory, { recursive: true });
      appendFileSync(join(directory, 'lifecycle.jsonl'), JSON.stringify({ at: new Date().toISOString(), event, ...detail }) + '\n');
    } catch { /* diagnostics cannot disable a plugin */ }
  };
}
