/** Model-free S04 child: only the owning test supplies scratch environment addresses. */
import { spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { resolveRuntimeDirectoryWithBranch } from '../../src/embedding/broker/runtime-root.js';
import { resolveModelsRoot } from '../../src/embedding/broker/constants.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { composeSpaceBroker } from '../../src/embedding/broker/space-broker.js';
import { readDefaultSelectionFacts } from '../../src/embedding/default-selection.js';
import { measureCudaGpu } from '../../src/embedding/gpu-detection.js';
import { documentTokenBudget } from '../../src/embedding/token-budget.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { configuredModelAbsence } from '../../src/host/v2/model-availability.js';
import { setup } from '../../src/host/v2/server.js';
import { outageToast } from '../../src/host/v2/rpc.js';
import { fixture } from '../host/v2/p1-fixtures.js';
import { fakeHost } from '../host/v2/fake-host.js';
import { processFile, backfillFileEmbeddings } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { readFileSourceReceipt } from '../../src/files/source-state.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

const mode = process.argv[2];
let result: unknown;
if (mode === 'serialize') {
  // Exercise this fixture's real result writer beyond a pipe buffer without model work.
  result = { payload: 'S04_HEAD|' + 'x'.repeat(1 << 20) + '|S04_TAIL' };
} else if (mode === 'formula') {
  result = { runtime: resolveRuntimeDirectoryWithBranch(), models: resolveModelsRoot() };
} else if (mode === 'invalid-policy') {
  let io = 0;
  const block = () => { io++; throw Object.assign(new Error('S04 policy reached artifact I/O'), { code: 'ENOENT' }); };
  const spies = [spyOn(fs, 'statSync').mockImplementation(block), spyOn(fs, 'readFileSync').mockImplementation(block)];
  try {
    const availability = configuredModelAbsence(CONFIG_DEFAULTS), provider = availability.provider;
    result = { modelWork: availability.modelWork, cause: provider?.startRefusal?.cause, action: provider?.setup_action,
      modelId: provider?.modelId, dimensions: provider?.dimensions, document: await provider?.embedDocument('synthetic'), io };
  } finally { for (const spy of spies) spy.mockRestore(); }
} else if (mode === 'invalid') {
  let io = 0, probes = 0;
  const block = () => { io++; throw Object.assign(new Error('S04 unexpected model/broker I/O'), { code: 'ENOENT' }); };
  const spies = [spyOn(fs, 'readFileSync').mockImplementation(block), spyOn(fs, 'statSync').mockImplementation(block),
    spyOn(fs, 'existsSync').mockImplementation(block), spyOn(fsp, 'stat').mockImplementation(async () => block()),
    spyOn(fsp, 'mkdir').mockImplementation(async () => block())];
  try {
    const production = composeProductionBroker({ executionProvider: 'webgpu', embeddingMode: 'gpu', idleShutdownMs: 300000 });
    const space = composeSpaceBroker(QWEN3_8B_SPACE, {});
    const facts = readDefaultSelectionFacts('win32', { read: block });
    const detection = await measureCudaGpu({ platform: 'win32', probe: async () => { probes++; throw new Error('probe must not run'); } });
    const availability = configuredModelAbsence(CONFIG_DEFAULTS);
    const budget = availability.provider ? documentTokenBudget(availability.provider) : 'unexpected provider absence';
    const nomicBudget = process.env.SAMS_MODELS_ROOT ? documentTokenBudget({ modelId: EMBEDDING_MODEL_ID }) : null;
    result = { production, space, facts: facts ?? null, detection, budget, nomicBudget,
      cause: availability.provider?.startRefusal?.cause, action: availability.provider?.setup_action,
      modelWork: availability.modelWork, io, probes };
  } finally { for (const spy of spies) spy.mockRestore(); }
} else if (mode === 'setup' || mode === 'disabled' || mode === 'missing') {
  const f = fixture('s04-service'), host = fakeHost(f.directory);
  fs.writeFileSync(join(f.directory, 'sams.json'), JSON.stringify({ federation_root: false,
    file_include_patterns: CONFIG_DEFAULTS.file_include_patterns, ...(mode === 'disabled' ? { embedding_broker_enabled: false } : {}) }));
  let state!: SAMSPluginState;
  const cleanup = await setup(host, { environment: f.environment, observe(_activation, value) { state = value; } });
  try {
    const call: any = { id: 's04', sessionID: 's04-session', messageID: 's04-message', agent: 'state-manager',
      signal: new AbortController().signal, progress: async () => {} };
    const invoke = async (name: string, args: any) => {
      const response: any = await host.tools.get(name)!.execute(args, call);
      return JSON.parse(response.content[0].text);
    };
    const scope = new FileScope(state.resolvedConfig);
    // The CPU-only startup scan establishes the file policy asynchronously, independently of model work.
    for (let i = 0; i < 150 && readFileSourceReceipt(state.db!)?.policy_fingerprint !== scope.fingerprint; i++) await Bun.sleep(20);
    fs.writeFileSync(join(f.directory, 'note.md'), '# S04\n\nS04_KEYWORD_ONLY');
    const indexed = processFile(state.db!, f.directory, 'note.md', state.resolvedConfig.file_category_suffixes,
      state.resolvedConfig.file_authority_patterns, state.resolvedConfig.file_index_code_extensions, state.embeddingProvider,
      { scope });
    const drained = await backfillFileEmbeddings(state.db!, state.embeddingProvider!);
    const search = await invoke('file_search', { query: 'S04_KEYWORD_ONLY' });
    const status = (await invoke('sams_status', {})).projects[0];
    result = { modelWork: state.host?.modelWork, indexed: indexed.outcome, drained,
      pending: state.db!.query<{ embedding_status: string }, []>('SELECT embedding_status FROM project_files').all(),
      hits: search.results.length, semanticUnavailable: search.semantic_unavailable,
      embeddingService: status.embedding_service, warnings: host.rpcEvents.map(event => outageToast(event).message),
      current: await host.rpcRoutes.get('sams')!.currentAvailability({}) };
  } finally { await cleanup(); }
} else throw new Error('Unknown S04 fixture mode');
// A standalone fixture owns this host process, not the process-realm broker client.
// All service work, including the existing awaited finally/Cleanup, precedes this
// complete synchronous write. A failed work/Cleanup/write must still exit nonzero.
fs.writeFileSync(1, 'S04_RESULT ' + JSON.stringify(result) + '\n');
process.exit(0);
