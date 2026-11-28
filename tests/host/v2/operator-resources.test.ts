/** Author: Partner-GPT 2026-11-05T07:10:08-06:00 — S2: preserve available v1 instructions; do not advertise absent packet resources. */
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { samsControl, skipWithout } from '../../fixtures/external-material.js';
import { gpuIncidentDiagnosisPath, gpuStatusSetupAction, vectorAuditCommands, vectorStatus } from '../../../src/read/embedding-status.js';

// The oracle is the clean e1d00c60 field build (SAMS_TEST_SAMS_CONTROL). Without
// it the comparison with that build is skipped (and reported); the rest runs.
const CONTROL = samsControl();
const skip = skipWithout(CONTROL, import.meta.path, 'comparison with the e1d00c60 field build');
const field = CONTROL.root?.replaceAll('\\', '/') ?? '';
if (!skip && (Bun.spawnSync(['git', '-C', field, 'rev-parse', 'HEAD']).stdout.toString().trim() !== 'e1d00c60ad02368069f1fa3abb98bc1cef37a22d'
  || Bun.spawnSync(['git', '-C', field, 'diff', '--quiet', 'HEAD', '--']).exitCode !== 0))
  throw new Error('S2 preservation requires the independent clean e1d00c60 field control');
const control = skip ? null : await import(pathToFileURL(join(field, 'src/read/embedding-status.ts')).href);

test('packet-f2 S2: present resources retain output; absent resources emit no audit command or guide path', () => {
  const audit = fileURLToPath(new URL('../../../scripts/vector-audit.ts', import.meta.url));
  const guide = gpuIncidentDiagnosisPath(), exists = fs.existsSync;
  expect(exists(audit)).toBe(true); expect(exists(guide)).toBe(true);
  const { db } = createTestDb(); seedProjectMeta(db);
  db.query("INSERT INTO state_entries(entry_id,type,title,content,actor_type,embedding_status) VALUES ('test-project:1','constraint','Pending','Pending entry','agent','pending')").run();
  const databasePath = 'C:/synthetic-packet-f2/status.db';
  const status = () => vectorStatus(db, null, new Map(), databasePath, []);
  const gpu = { consecutive_failures: 4, since: '2026-11-01T09:00:00-05:00', last_failure_cause: 'device_lost' };
  const present = status(), presentGpu = gpuStatusSetupAction(gpu);
  // Exact field bytes after replacing only the two checkout-specific absolute resource paths.
  if (control) {
    const fieldBytes = (value: unknown) => JSON.stringify(value, (_key, value) => typeof value === 'string'
      ? value.replaceAll(join(field, 'scripts/vector-audit.ts'), audit).replaceAll(control.gpuIncidentDiagnosisPath(), guide) : value);
    expect(JSON.stringify(present)).toBe(fieldBytes(control.vectorStatus(db, null, new Map(), databasePath, [])));
    expect(JSON.stringify(presentGpu)).toBe(fieldBytes(control.gpuStatusSetupAction(gpu)));
  }
  expect(present.audit).toEqual(vectorAuditCommands(databasePath));
  expect(JSON.stringify(present.audit)).toContain('vector-audit.ts');
  expect(presentGpu).toContain(`, following ${guide}, then tell the user`);
  const missing = spyOn(fs, 'existsSync').mockImplementation(path => path === audit || path === guide ? false : exists(path));
  try {
    const absent = status();
    expect(missing).toHaveBeenCalledWith(audit);
    expect(absent.audit).toBeUndefined();
    const { audit: _audit, ...unchanged } = present;
    expect(JSON.stringify(absent)).toBe(JSON.stringify(unchanged));
    expect(gpuStatusSetupAction(gpu)).toBe(presentGpu.replace(`, following ${guide}`, ''));
    expect(missing).toHaveBeenCalledWith(guide);
    expect(gpuStatusSetupAction(gpu)).not.toContain('undefined');
  } finally { missing.mockRestore(); db.close(); }
});
