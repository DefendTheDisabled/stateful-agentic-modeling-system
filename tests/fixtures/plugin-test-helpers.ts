import {
  initializePlugin,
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

// The v1 invoker (invokeTestSamsPlugin, a wrapper over samsPlugin) is retired with the v1 plugin entry (release E1-B).
// Tests that need a host build an explicit fake one: tests/host/v2/fake-host.ts.
