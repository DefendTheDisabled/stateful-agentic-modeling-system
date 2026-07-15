import {
  initializePlugin,
  samsPlugin,
  type InitializePluginOptions,
  type SAMSPluginState,
} from '../../src/plugin/index.js';
import {
  assertPathInsideIsolationRoot,
  buildCurrentIsolatedChildEnvironment,
} from '../isolation/harness.js';

/** Initialize the product through explicit dependencies, without a test mode in production source. */
export function initializeTestPlugin(
  options: Omit<InitializePluginOptions, 'environment' | 'projectPath'> & { projectPath: string },
): SAMSPluginState {
  assertPathInsideIsolationRoot(options.projectPath ?? '');
  return initializePlugin({
    ...options,
    environment: buildCurrentIsolatedChildEnvironment(),
  });
}

export async function invokeTestSamsPlugin(
  input: Parameters<typeof samsPlugin>[0],
): Promise<Awaited<ReturnType<typeof samsPlugin>>> {
  assertPathInsideIsolationRoot(input.directory);
  assertPathInsideIsolationRoot(input.worktree);
  return samsPlugin(input);
}
