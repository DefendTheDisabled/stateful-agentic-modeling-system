/**
 * CP-stm-094 G-B fixture: a Bun runtime preload that makes every prompt-file load throw, so a
 * child process exercises system-instructions.ts's minimal fallback strings. Used only through
 * `bun --preload` in a subprocess (tests/plugin/system-instructions.test.ts), never imported by
 * the test runner itself, so no other test file sees the forced failure.
 */
import { plugin } from 'bun';

const FAIL = "throw new Error('CP-stm-094 forced prompt-load failure')";

plugin({
  name: 'cp094-prompt-load-failure',
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]prompts[\\/]loader\.ts$/ }, () => ({
      loader: 'ts',
      contents: [
        'loadPrompt', 'loadBaseInstructions', 'loadStateUpdateInstructions', 'loadSetupInstructions',
        'loadOnboardingInstructions', 'loadSamsCompactionPrompt', 'loadStandardCompactionPrompt',
        'loadFreshCompactionPrompt', 'loadSamsCheckInstructions', // CP-stm-104
      ].map(name => `export function ${name}(..._args: unknown[]): string { ${FAIL}; }`).join('\n')
        + '\nexport function clearPromptCache(): void {}\n',
    }));
  },
});
