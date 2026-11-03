/** Public-data-only crash fixture: killed inside a model-free attempt, before publication. */
import { writeFileSync } from 'node:fs';
import { measureLinuxGpu } from '../../src/embedding/gpu-detection-linux.js';
const options = JSON.parse(await Bun.file(process.argv[2]!).text());
await measureLinuxGpu({ ...options, probe: async () => {
  writeFileSync(process.argv[3]!, 'entered model-free probe');
  await new Promise(() => {});
  throw new Error('unreachable');
} });
