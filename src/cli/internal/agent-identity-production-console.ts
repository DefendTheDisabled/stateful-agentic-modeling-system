/**
 * CP-060 source-owned production console and fixture-only test seam.
 *
 * This module is intentionally absent from the package public API. The scoped
 * fixture console is consulted only after the caller has passed the existing
 * fixture-only path/isolation proof; approved-root production always uses the
 * process console below.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { fstatSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { isatty } from 'node:tty';

export interface Cp060ProductionTerminalState {
  stdinAttached: boolean;
  stdoutAttached: boolean;
  stdinIsTty: boolean;
  stdoutIsTty: boolean;
  stdinIsCharacterDevice: boolean;
  stdoutIsCharacterDevice: boolean;
}

export interface Cp060ProductionChallengePrompt {
  challenge: string;
  expectedResponse: string;
  operatorPresenceLimit: string;
}

export interface Cp060ProductionChallengeConsole {
  terminal: Cp060ProductionTerminalState;
  displayAndReadExactResponse(input: Cp060ProductionChallengePrompt): Promise<string>;
}

export type Cp060FixtureProductionEvent =
  | 'invocation-created'
  | 'tty-validated'
  | 'challenge-displayed'
  | 'response-read'
  | 'authorization-created'
  | 'post-approval-authority-validated'
  | 'post-approval-live-prestate-validated'
  | 'live-prestate-created'
  | 'production-attempt-created'
  | `guard:${string}`;

interface Cp060FixtureProductionContext {
  console: Cp060ProductionChallengeConsole;
  onEvent?: (event: Cp060FixtureProductionEvent) => void;
}

const fixtureProductionContext = new AsyncLocalStorage<Cp060FixtureProductionContext>();

function descriptorIsCharacterDevice(fd: number): boolean {
  try {
    return isatty(fd) && fstatSync(fd).isCharacterDevice();
  } catch {
    return false;
  }
}

function sourceOwnedProductionConsole(): Cp060ProductionChallengeConsole {
  const stdinFd = typeof process.stdin?.fd === 'number' ? process.stdin.fd : -1;
  const stdoutFd = typeof process.stdout?.fd === 'number' ? process.stdout.fd : -1;
  return {
    terminal: {
      stdinAttached: process.stdin !== undefined && process.stdin.readable && !process.stdin.destroyed,
      stdoutAttached: process.stdout !== undefined && process.stdout.writable && !process.stdout.destroyed,
      stdinIsTty: process.stdin?.isTTY === true,
      stdoutIsTty: process.stdout?.isTTY === true,
      stdinIsCharacterDevice: stdinFd >= 0 && descriptorIsCharacterDevice(stdinFd),
      stdoutIsCharacterDevice: stdoutFd >= 0 && descriptorIsCharacterDevice(stdoutFd),
    },
    async displayAndReadExactResponse(input): Promise<string> {
      process.stdout.write([
        '',
        'CP-060 production operator-presence challenge',
        input.operatorPresenceLimit,
        `Challenge: ${input.challenge}`,
        'Expected response (case-sensitive, one line):',
        input.expectedResponse,
        '',
      ].join('\n'));
      const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
      try {
        return await reader.question('Response: ');
      } finally {
        reader.close();
      }
    },
  };
}

/**
 * Internal compile-time fixture route. It is deliberately not re-exported by
 * src/index.ts and supplies no CLI flag or production option. The production
 * runner ignores this context unless --fixture-test-only has already passed
 * the complete canonical/disjoint/non-link isolation gate.
 */
export async function withCp060FixtureProductionConsoleForTest<T>(
  context: Cp060FixtureProductionContext,
  operation: () => Promise<T>,
): Promise<T> {
  return fixtureProductionContext.run(context, operation);
}

/** Called only after the fixture/production authority gate has completed. */
export function cp060ProductionConsoleAfterAuthorityGate(
  fixtureTestOnly: boolean,
): Cp060ProductionChallengeConsole {
  if (!fixtureTestOnly) return sourceOwnedProductionConsole();
  const fixture = fixtureProductionContext.getStore();
  if (!fixture) {
    // A normal CLI invocation, including one carrying --fixture-test-only,
    // never receives a non-interactive reader.
    return sourceOwnedProductionConsole();
  }
  return fixture.console;
}

export function emitCp060FixtureProductionEvent(
  fixtureTestOnly: boolean,
  event: Cp060FixtureProductionEvent,
): void {
  if (!fixtureTestOnly) return;
  fixtureProductionContext.getStore()?.onEvent?.(event);
}
