/** CP-stm-108 C20: pinned supply, with no model/runtime imports or work at module load.
 * Source: evidence/cp108/step1/raw/test-root-manifest.json (master 95d0bbb8's CP §2.2.3).
 * Paths are relative to CP-097's model root M. No download or model-root selection lives here.
 */
import { createHash } from 'node:crypto';
import { createReadStream, type BigIntStats } from 'node:fs';
import { readFile, stat, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { samsDebug } from './debug.js';

export interface ModelArtifact { readonly path: string; readonly bytes: number; readonly sha256: string }
export const LLAMA_CPP_BUILD = Object.freeze({ tag: 'b11811', commit: 'dfeea520058802ef3528d7a262d3fc4a91268cf9',
  directory: 'llama.cpp/b11811-win-cuda-13.4-x64' });
export const QWEN3_8B_GGUF: ModelArtifact = Object.freeze({
  path: 'Qwen/Qwen3-Embedding-8B-GGUF/Qwen3-Embedding-8B-Q8_0.gguf', bytes: 8_047_105_824,
  sha256: 'd20ddc71e8a5c4344f2343481e242233a997dc5eaff442427a945836c97b4deb',
});
export const LLAMA_CPP_ARCHIVES: readonly ModelArtifact[] = Object.freeze([
  Object.freeze({ path: 'llama-b11811-bin-win-cuda-13.4-x64.zip', bytes: 159_842_135,
    sha256: 'c6c48d08df55950b0e2455a9bd2e51ce9703b7f12a6078e70a6cde910f49c5fe' }),
  Object.freeze({ path: 'cudart-llama-bin-win-cuda-13.4-x64.zip', bytes: 423_535_356,
    sha256: '738f8c251ac22b70c3ae6f83a10cf222725df0395246a2cf58f32bdb85fbe668' }),
]);

// Every extracted file, not just the server executable. These are pinned bytes, not a directory scan.
const LLAMA_FILES: readonly (readonly [string, number, string])[] = [
  ['cublas64_13.dll', 54942320, '1119dbca0a808e0c8850bb4221e330daf0b5ddb348d62d37b6ac533854723df9'],
  ['cublasLt64_13.dll', 492752496, '0f5bc315fef706b5626248ebd74e8a48a9e82fa2f0cad38330f5f70984913107'],
  ['cudart64_13.dll', 551024, '05bfafcb97bd53b0089568a96e1e5bd6921637bd0853ff7f5342bd31a6a16890'],
  ['ggml-base.dll', 805376, 'f4cd05b20c185e5d51e7ce2fc3e6d2bdb06fee21726425f315405d590044d8c9'],
  ['ggml-cpu-alderlake.dll', 1419264, 'd5018c11237371d9c403d961a0579733683eec071d8a684031321effc4b90d69'],
  ['ggml-cpu-cannonlake.dll', 1613824, '937beabbaeeb319116dd2f27afb6e0ee15d7fb7b5eaa7e10fba5baf7ba243f87'],
  ['ggml-cpu-cascadelake.dll', 1587200, '9affac3106fd951f02cad922044b49e2f00e7ce1d53ad159fc619d87ff59d478'],
  ['ggml-cpu-cooperlake.dll', 1596416, 'c4adb66ecc21113cd18fa9185e963d4225ec34d236a45ca6151a8e33a4a05fc8'],
  ['ggml-cpu-haswell.dll', 1424384, 'a6e4ffff0b3e7bc11a876d8468499e2763c8b8f2c259daabe1f35551d43a6223'],
  ['ggml-cpu-icelake.dll', 1593344, '16514684ad898b30cdb8de497bfbf4a3b94b7ca65961048608ad4242af212697'],
  ['ggml-cpu-ivybridge.dll', 1305600, '95366ca8c0f7a374e4d7466abe47a7d3073ccfa08fd45123d02f11e5afffbed4'],
  ['ggml-cpu-piledriver.dll', 1298432, '27c30655ec6dccc6ea7c02240a354ba959e914056400196e31dfecb186f5e570'],
  ['ggml-cpu-sandybridge.dll', 1294848, '05625c6bda2212d14444185f3d9687ff7842a3d0aa02deb9ab7061d0d9558fc5'],
  ['ggml-cpu-sapphirerapids.dll', 1873408, 'b263509593fde546701597d9641211b02d180635835a3726e8c76f86b0639a7b'],
  ['ggml-cpu-skylakex.dll', 1607168, '1b1de3b58e990b3aebcbc89814b3abed83d7c7bf66b9dda66be97afd77026a98'],
  ['ggml-cpu-sse42.dll', 920576, '39a6203f07dd4d05be90420f6c92466744feb5adac0c0d9513a9ebd1c797703a'],
  ['ggml-cpu-x64.dll', 913920, '6fbaeb51e93608ca256e7d6ef69dde47ceef5cfdf0e9e687540e242ec37e5fc0'],
  ['ggml-cpu-zen4.dll', 1603072, 'b0879e6efb8cee76f5b308c9708adef4d1954a9261a6f25d642818c3e998175e'],
  ['ggml-cuda.dll', 149893632, '2babd40677e0dfe46a89f922340dd0788c9ad7b2aebd7fb065dc40eb3ebd883b'],
  ['ggml-rpc-server.exe', 117248, '94664eba344aa902cfa80db577fcff21ab342c93b5fa01ead5471b049087a6d8'],
  ['ggml-rpc.dll', 231424, '6ee27b653b2c669d3f3c9d358389e4d520e332d7b016aa1c60623fb2b7a8f433'],
  ['ggml.dll', 78848, '169e3c1f41e5be5332fcb36bacc4c2de0b631a9da0aecb376bea76766035046f'],
  ['libomp.dll', 768000, 'a12116ba72d1d6820407cf30be23da04ce79d6bb8a71a5ee71759c5a1faa6f1c'],
  ['LICENSE-LLVM-OpenMP', 19741, 'fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4'],
  ['llama-batched-bench-impl.dll', 61952, '7eff016f6afbaf98030cc906359304c30f8d497c9d3ee776f780b6c4541217f1'],
  ['llama-batched-bench.exe', 9216, 'fba32686c8cb4712783f9d016a7dbb349ef82de25e07bfee933047c957e39b44'],
  ['llama-bench-impl.dll', 404480, '6d86a24a342c4cfc3ac80506d3eb5ace23c108a06e872b9f0867c4194f269e9c'],
  ['llama-bench.exe', 9216, 'fda98f6f3ded2e5d6caedd27e9c16b8f0c4e6f96ba1ddd8ae32060bc63da0330'],
  ['llama-cli-impl.dll', 3364864, 'a642dabc8a34086306d1a71cbab6592de5a45b07d74452355753f5746ac35520'],
  ['llama-cli.exe', 9216, 'e85cfd8686edd444783ffbaa170bd1991c3db5669def26d6a91e61d3dea676f1'],
  ['llama-common.dll', 8211968, '56f647b26d7f39c199631e9dbb42e59a143b57dbde266f59af175227da780876'],
  ['llama-completion-impl.dll', 140800, '2c64a2e7d2680897eab360e7319fcc8f2c3d671339765c8347940e1a542c2ded'],
  ['llama-completion.exe', 9216, '9f5c54b38efcbfc8cecf9f58a5505f58e1856f99177f6739bd62a28a134191e5'],
  ['llama-connect.exe', 11473920, '9f2bdd778f96971995a80add8d6b2478c156f799933337a19dbf80cdaad21b1d'],
  ['llama-fit-params-impl.dll', 43520, 'dcf9d71b0e9349f0f735910710edb44c5300246a34be9b5eeb2cba6ce310414b'],
  ['llama-fit-params.exe', 9216, 'c2c7db1fb7a907ba818542f6183cd008b2c5226eb09e9cff2edbd5483be06bcd'],
  ['llama-gemma3-cli.exe', 27136, '0cb12e6155808f35b21663bccdb57a72779e76af6b68a3a2460566ce4090cfc1'],
  ['llama-gguf-split.exe', 60416, '30f0817e5aab2fd4fddbc5e9e34080754f3cd03f441211e40fcfd6e7e6900a08'],
  ['llama-imatrix.exe', 252928, 'a01cef8f943adfb0fde4ec733778d3320cd766aa4e392c5a512c6c24e71c0028'],
  ['llama-llava-cli.exe', 27136, '0cb12e6155808f35b21663bccdb57a72779e76af6b68a3a2460566ce4090cfc1'],
  ['llama-minicpmv-cli.exe', 27136, '0cb12e6155808f35b21663bccdb57a72779e76af6b68a3a2460566ce4090cfc1'],
  ['llama-mtmd-cli.exe', 97280, '6455aeec139b7adef45560123f67fac85a62c34015b6a03ff61ff522cdd14977'],
  ['llama-mtmd-debug.exe', 55808, 'a75951e39b6c997d8293fa7bfedb79e4152c31a51bbddf85f0927ef1a85da726'],
  ['llama-perplexity-impl.dll', 197632, 'ae4783235c87ee117c9784e63900343a07b699ec6f020603905d94a4c44dd5a5'],
  ['llama-perplexity.exe', 9216, '4b8111f3275287e6e7e26b48d7ad6da5cd005c71cb71cd9894f175d48b344e8f'],
  ['llama-quantize-impl.dll', 137216, '65996366d180a44bd9775e27644c7f4a0e8785a956082d14c86220634e0ed541'],
  ['llama-quantize.exe', 9216, '5c3257dd05d33bb107e32477429b155e63bffb8d188f7a7e3906c065ba9710cb'],
  ['llama-qwen2vl-cli.exe', 27136, '0cb12e6155808f35b21663bccdb57a72779e76af6b68a3a2460566ce4090cfc1'],
  ['llama-results.exe', 46592, 'f9033b71832008574eccc23c651cc990c289e43077b2c924bcb66fde756cd516'],
  ['llama-server-impl.dll', 9587200, '6203b0f591bd6d2b1f693822951a67a006d02df3f1260dac072e731088ba541e'],
  ['llama-server.exe', 9216, '804f5312996f54cc0740cf0758a57e2ab13d8baaf5e1d473adcab521f8cbb727'],
  ['llama-tokenize.exe', 58880, '6641d520991f44082fa371d85bd3bfbba715a971b228ad2072e007be0279a818'],
  ['llama-tts.exe', 42496, '8cb4271ee29f05e5c5af8312f76b472c797b985fe3208c4006996be42f0195a9'],
  ['llama.dll', 3603456, 'a69ae73c5bc93bf0379029a40564c208a32d801ca2a39b10b46f0e409ff647b0'],
  ['llama.exe', 104960, 'ce1c22d3a8204beaad3a8b9d74222e762a4f4bb12ea9cb10104f03a43f34279c'],
  ['mtmd.dll', 1929216, 'f27c8204f099058041b34fcda6fe6695f88d5d47211438dbfd525c33dff90174'],
];
export const LLAMA_CPP_FILES: readonly ModelArtifact[] = Object.freeze(LLAMA_FILES.map(([name, bytes, sha256]) =>
  Object.freeze({ path: `${LLAMA_CPP_BUILD.directory}/${name}`, bytes, sha256 })));
export const QWEN3_8B_ARTIFACTS: readonly ModelArtifact[] = Object.freeze([QWEN3_8B_GGUF, ...LLAMA_CPP_FILES]);

/** CP-stm-121 contracts (b)/(e). Part A supplies the pinned Linux closure at integration. */
export function llamaBuildFor(platform: string = process.platform): Readonly<{ tag: string; commit: string; directory: string }> {
  return platform === 'linux' ? { ...LLAMA_CPP_BUILD, directory: 'llama.cpp/b11811-ubuntu-cuda-13.4-x64' } : LLAMA_CPP_BUILD;
}
export function llamaServerExecutable(modelsRoot: string, platform: string = process.platform): string {
  return join(modelsRoot, llamaBuildFor(platform).directory, platform === 'linux' ? 'llama-server' : 'llama-server.exe');
}
export function llamaRuntimeArtifacts(platform: string = process.platform): readonly ModelArtifact[] {
  // Empty is deliberately ineligible, never permission to execute unpinned Linux bytes.
  return platform === 'linux' ? [] : LLAMA_CPP_FILES.filter(file => /\/(?:llama-server\.exe|.*\.dll)$/.test(file.path));
}

interface ArtifactStamp extends ModelArtifact { readonly mtimeNs: string }
export interface ModelArtifactReceipt { readonly version: 1; readonly files: readonly ArtifactStamp[] }
export type ArtifactVerification = {
  readonly ok: true; readonly receipt: ModelArtifactReceipt; readonly rehashed: number;
  /** A matching receipt is on disk (newly written or reused). False does not invalidate verified artifact bytes. */
  readonly receiptPersisted: boolean;
} | { readonly ok: false; readonly reason: 'artifact_absent' | 'artifact_size' | 'artifact_hash' | 'artifact_changed'; readonly path: string };
export interface ArtifactVerificationOptions {
  /** Compiled manifests only. Injection supports small deterministic fixtures without hashing an 8 GB model. */
  readonly artifacts?: readonly ModelArtifact[];
  readonly receiptPath?: string;
}
export function modelArtifactReceiptPath(root: string): string {
  return join(root, dirname(QWEN3_8B_GGUF.path), 'sams-artifact-receipt.json');
}
/** Diagnostic deduplication only; this never caches artifact validity or avoids a hash. */
const warnedReceiptWrites = new Set<string>();
function artifactPath(root: string, relative: string): string {
  if (isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..' || part === '')) {
    throw new Error('CP108_INVALID_ARTIFACT_PATH');
  }
  return join(root, relative);
}
async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Preparation hashes every pinned byte; subsequent host/worker checks use the exact same verifier.
 * A receipt is a same-user performance shortcut, not an additional confidentiality/security boundary.
 */
export function prepareModelArtifacts(root: string, options: ArtifactVerificationOptions = {}): Promise<ArtifactVerification> {
  return checkModelArtifacts(root, options, true);
}
export function verifyModelArtifacts(root: string, options: ArtifactVerificationOptions = {}): Promise<ArtifactVerification> {
  return checkModelArtifacts(root, options, false);
}
async function checkModelArtifacts(root: string, options: ArtifactVerificationOptions, full: boolean): Promise<ArtifactVerification> {
  const artifacts = options.artifacts ?? QWEN3_8B_ARTIFACTS;
  const receiptPath = options.receiptPath ?? modelArtifactReceiptPath(root);
  let prior: ModelArtifactReceipt | null = null;
  if (!full) {
    try {
      const parsed = JSON.parse(await readFile(receiptPath, 'utf8'));
      if (parsed?.version === 1 && Array.isArray(parsed.files)) prior = parsed;
    } catch { /* Absent/malformed receipts require a full hash, not assumed validity. */ }
  }
  const files: ArtifactStamp[] = [];
  let rehashed = 0;
  for (const artifact of artifacts) {
    const path = artifactPath(root, artifact.path);
    let before: BigIntStats;
    try { before = await stat(path, { bigint: true }); }
    catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
    if (!before.isFile() || before.size !== BigInt(artifact.bytes)) return { ok: false, reason: 'artifact_size', path: artifact.path };
    const cached = prior?.files.find(f => f?.path === artifact.path);
    if (!cached || cached.bytes !== artifact.bytes || cached.sha256 !== artifact.sha256 || cached.mtimeNs !== before.mtimeNs.toString()) {
      let digest: string;
      try { digest = await hashFile(path); }
      catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
      rehashed++;
      if (digest !== artifact.sha256) return { ok: false, reason: 'artifact_hash', path: artifact.path };
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (!after || before.size !== after.size || before.mtimeNs !== after.mtimeNs) return { ok: false, reason: 'artifact_changed', path: artifact.path };
    }
    files.push({ ...artifact, mtimeNs: before.mtimeNs.toString() });
  }
  const receipt: ModelArtifactReceipt = { version: 1, files };
  if (full || rehashed || prior?.files.length !== files.length) {
    const temporary = `${receiptPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(receipt) + '\n', { flag: 'wx' });
      await rename(temporary, receiptPath);
    } catch {
      await unlink(temporary).catch(() => {});
      if (!warnedReceiptWrites.has(receiptPath)) {
        warnedReceiptWrites.add(receiptPath);
        samsDebug.warn('model-artifacts', 'Verified artifacts have no new receipt; later starts will rehash', { reason: 'receipt_unwritable' });
      }
      return { ok: true, receipt, rehashed, receiptPersisted: false };
    }
  }
  return { ok: true, receipt, rehashed, receiptPersisted: true };
}

/** CP-stm-121: check only the bytes a model-free device probe executes. Never publish a
 * subset receipt over the full model receipt, and never inspect or hash the GGUF.
 */
export async function verifyModelArtifactSubset(root: string, artifacts: readonly ModelArtifact[],
  options: { readonly receiptPath?: string; readonly signal?: AbortSignal } = {}): Promise<ArtifactVerification> {
  let prior: ModelArtifactReceipt | null = null;
  try {
    const parsed = JSON.parse(await readFile(options.receiptPath ?? modelArtifactReceiptPath(root), 'utf8'));
    if (parsed?.version === 1 && Array.isArray(parsed.files)) prior = parsed;
  } catch { /* The receipt is optional. Hash the executed bytes when absent. */ }
  const files: ArtifactStamp[] = [];
  let rehashed = 0;
  for (const artifact of artifacts) {
    options.signal?.throwIfAborted();
    const path = artifactPath(root, artifact.path);
    const before = await stat(path, { bigint: true }).catch(() => null);
    if (!before) return { ok: false, reason: 'artifact_absent', path: artifact.path };
    if (!before.isFile() || before.size !== BigInt(artifact.bytes)) return { ok: false, reason: 'artifact_size', path: artifact.path };
    const cached = prior?.files.find(f => f?.path === artifact.path);
    if (!cached || cached.bytes !== artifact.bytes || cached.sha256 !== artifact.sha256 || cached.mtimeNs !== before.mtimeNs.toString()) {
      let digest: string;
      try { digest = await hashFile(path); } catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
      rehashed++;
      if (digest !== artifact.sha256) return { ok: false, reason: 'artifact_hash', path: artifact.path };
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (!after || before.size !== after.size || before.mtimeNs !== after.mtimeNs) return { ok: false, reason: 'artifact_changed', path: artifact.path };
    }
    files.push({ ...artifact, mtimeNs: before.mtimeNs.toString() });
  }
  options.signal?.throwIfAborted();
  return { ok: true, receipt: { version: 1, files }, rehashed, receiptPersisted: prior !== null && rehashed === 0 };
}
