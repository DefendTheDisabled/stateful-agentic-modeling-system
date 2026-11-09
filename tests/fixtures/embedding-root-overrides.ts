/** Common-line child: no provider, broker, model, native engine or v2 import. */
import { resolveRuntimeDirectoryWithBranch } from '../../src/embedding/broker/runtime-root.js';
import { resolveModelsRoot } from '../../src/embedding/broker/constants.js';
try { console.log(JSON.stringify({ runtime: resolveRuntimeDirectoryWithBranch(), models: resolveModelsRoot() })); }
catch (error) { const value = error as { code?: string; key?: string }; console.log(JSON.stringify({ code: value.code, key: value.key })); process.exitCode = 2; }
