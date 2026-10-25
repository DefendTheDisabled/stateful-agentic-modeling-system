import type { Context } from '@sams/opencode-v2';

/** P1 subset only. Native response envelopes and further domains arrive with their phases. */
export function fakeHost(directory: string, canonical = directory): Context & { generationCalls: number; subscriptions: number } {
  const host = {
    location: { directory, project: { id: 'fixture-project', directory: canonical, canonical } },
    app: { name: 'opencode', version: 'f4570e46c9', channel: 'test' },
    options: {}, generationCalls: 0, subscriptions: 0,
    event: {
      subscribe({ signal }: { signal?: AbortSignal } = {}): AsyncIterable<unknown> {
        return {
          async *[Symbol.asyncIterator]() {
            host.subscriptions++;
            try {
              if (!signal?.aborted) await new Promise<void>(resolve => {
                signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            } finally { host.subscriptions--; }
          },
        };
      },
    },
  };
  return host;
}
