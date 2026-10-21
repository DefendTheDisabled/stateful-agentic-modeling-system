/** Model-free WB target, speaking the real worker protocol through the production host. */
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { FrameReader, encodeResponseFrame } from '../../../src/embedding/broker/framing.js';
import { encodeSuccessHeader, encodeVectorPayload, parseEmbeddingRequestBytes, parseWorkerRelease } from '../../../src/embedding/broker/protocol.js';
import { canonicalComparedCore, type ComparedCore } from '../../../src/embedding/broker/execution-profile.js';

const root = join(process.cwd(), '..');
const profile = JSON.parse(readFileSync(join(root, 'profile.json'), 'utf8')) as ComparedCore;
appendFileSync(join(root, 'worker-starts.jsonl'), JSON.stringify({
  pid: process.pid, parent: process.ppid, executable: process.execPath,
  bun: Bun.version, mode: process.env.BUN_BE_BUN, conditions: process.execArgv,
}) + '\n');
const reader = new FrameReader('request');
let generation: string | null = null;
process.stdin.on('data', (chunk: Buffer) => {
  reader.push(chunk);
  for (;;) {
    const frame = reader.next();
    if (!frame) break;
    if (generation === null) {
      const release = parseWorkerRelease(frame.json);
      if (!release.ok) process.exit(72);
      generation = release.value.workerGeneration;
      process.stdout.write(encodeResponseFrame(JSON.stringify({
        status: 'ready', executionProfile: profile, canonicalProfile: canonicalComparedCore(profile),
        runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: process.platform === 'linux' ? cpus().length : Number(process.env.NUMBER_OF_PROCESSORS) },
      })));
      continue;
    }
    const parsed = parseEmbeddingRequestBytes(frame.jsonBytes);
    if (!parsed.ok) process.exit(72);
    const request = parsed.value;
    const vectors = request.texts.map(() => {
      const vector = new Float32Array(768); vector[0] = 1; return vector;
    });
    const payload = encodeVectorPayload(vectors);
    process.stdout.write(encodeResponseFrame(encodeSuccessHeader(request.requestId, generation, vectors.length), payload));
  }
});
const death = setInterval(() => {
  const trigger = join(root, 'worker-die');
  if (!existsSync(trigger)) return;
  unlinkSync(trigger);
  clearInterval(death);
  process.exit(73);
}, 25);
process.stdin.on('close', () => { clearInterval(death); process.exit(0); });
