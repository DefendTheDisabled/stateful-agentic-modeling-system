/** CP-stm-097 B test fixture (audit D2-01): a parent that starts the Linux extractor as setup does (stdin a pipe it
 * holds), made to wait by the child's test seam, prints the child's pid and then waits until it is killed. */
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../../../src/embedding/setup/extract-child.ts', import.meta.url));
const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', script, 'absent.tar.gz', process.cwd(),
  Buffer.from('[]').toString('base64url')], { env: { PATH: process.env.PATH ?? '', SAMS_SETUP_EXTRACT_CHILD_TEST_HANG: '1' },
  stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
console.log(child.pid);
await new Promise(() => setInterval(() => {}, 60_000));
