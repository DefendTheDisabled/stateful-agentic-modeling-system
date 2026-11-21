/** CP-stm-097 T-FETCH-6 child: runs one download in a fresh process whose environment (HTTPS_PROXY, NO_PROXY) the test
 * set, as the service's own process would have it, and prints what happened. The test then searches this output —
 * including the full error text and stack — for the proxy credential. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SetupFetchError, downloadVerified } from '../../../src/embedding/setup/fetch.js';

const [url, bytes, sha256, destination, caPath] = process.argv.slice(2) as [string, string, string, string, string];
try {
  await downloadVerified({ url, bytes: Number(bytes), sha256 }, destination, {
    verify: async path => createHash('sha256').update(readFileSync(path)).digest('hex') === sha256,
    tls: { ca: readFileSync(caPath, 'utf8') },
    retryDelaysMs: [1, 1, 1], headerTimeoutMs: 4_000, stallTimeoutMs: 4_000,
  });
  console.log(JSON.stringify({ ok: true }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, cause: error instanceof SetupFetchError ? error.cause : 'other', text: String(error), stack: String((error as Error)?.stack) }));
  process.exitCode = 1;
}
