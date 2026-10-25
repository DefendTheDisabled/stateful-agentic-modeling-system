import type { Context, Cleanup } from '@sams/opencode-v2';

/** P1 subset only. Native response envelopes and further domains arrive with their phases. */
export function fakeHost(directory: string, canonical = directory) {
  let disposer: Cleanup | undefined;
  const host = {
    location: { directory, project: { id: 'fixture-project', directory: canonical, canonical } },
    app: { name: 'opencode', version: 'f4570e46c9', channel: 'test' },
    options: {}, generationCalls: 0, subscriptions: 0,
    async mount(setup: (context: Context) => Cleanup | Promise<Cleanup>) {
      disposer = await setup(host); return disposer;
    },
    evict() {
      if (!disposer) throw new Error('Location has no resolved Cleanup');
      return disposer(); // idle eviction does not import or set up another generation
    },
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
