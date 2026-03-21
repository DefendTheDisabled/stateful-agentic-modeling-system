/**
 * Pre-test cleanup script.
 *
 * Removes leaked .test-* temp directories from prior test runs.
 * Called automatically via package.json "pretest" hook before every `bun test`.
 *
 * Windows + SQLite WAL file locks cause afterEach rmSync to fail silently
 * (~50ms sleep isn't always enough for lock release). This script catches
 * the leaks at the start of the next run, ensuring fresh state.
 */

import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const cwd = process.cwd();
const TEST_DIR_PATTERNS = ['.test-fed-', '.test-remote-', '.test-files-search-'];

let cleaned = 0;

try {
  const entries = readdirSync(cwd);
  for (const entry of entries) {
    if (TEST_DIR_PATTERNS.some(p => entry.startsWith(p))) {
      const fullPath = join(cwd, entry);
      try {
        if (statSync(fullPath).isDirectory()) {
          rmSync(fullPath, { recursive: true, force: true });
          cleaned++;
        }
      } catch {
        // File lock still held — will get it next time
      }
    }
  }
} catch {
  // Ignore errors — cleanup is best-effort
}

if (cleaned > 0) {
  console.log(`[cleanup] Removed ${cleaned} leaked test temp dir${cleaned > 1 ? 's' : ''}`);
}
