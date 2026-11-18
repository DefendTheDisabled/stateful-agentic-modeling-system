import { randomUUID } from 'node:crypto';
import { settlementRegistry, type Diagnostic, type Residual } from './settlement.js';

export const CLEANUP_DRAIN_BOUND_MS = 5_000;
export type Cleanup = () => Promise<void>;
export type OwnedRun = <T>(kind: string, work: () => T | Promise<T>, leases?: readonly string[], sessionID?: string) => Promise<T>;

/** One activation, not one PID. Registrations and resource leases have different lifetimes. */
export class Activation {
  readonly owner: string;
  readonly abort = new AbortController();
  readonly operations = new Map<string, Residual>();
  readonly timers = new Set<ReturnType<typeof setTimeout>>();
  timerFirings = 0;
  readonly registrations: Array<() => void> = [];
  readonly resources: Array<{ name: string; close: () => void | Promise<void> }> = [];
  readonly registry = settlementRegistry();
  admitting = true;
  disposed = false;
  ready = false;
  readinessRoute: 'admission' | 'authority' | null = null;
  private completion?: Promise<void>;

  constructor(readonly locationKey: string, readonly record: Diagnostic = () => {}, readonly drainMs = CLEANUP_DRAIN_BOUND_MS) {
    this.owner = `sams-v2:${randomUUID()}@${locationKey}`;
  }

  publishReady(route: 'admission' | 'authority'): void {
    if (!this.admitting) return;
    this.readinessRoute = route;
    this.ready = true;
  }

  own(name: string, close: () => void | Promise<void>): void {
    if (!this.admitting) throw new Error('SAMS activation is closing');
    this.resources.push({ name, close });
  }

  register(release: () => void): void {
    if (!this.admitting) { release(); return; }
    this.registrations.push(release);
  }

  run: OwnedRun = <T>(kind: string, work: () => T | Promise<T>, leases: readonly string[] = [], sessionID?: string): Promise<T> => {
    if (!this.admitting) return Promise.reject(new Error('SAMS activation is closing'));
    const id = randomUUID();
    let fulfill!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<T>((resolve, fail) => { fulfill = resolve; reject = fail; });
    const operation: Residual = {
      id, owner: this.owner, kind, startedAt: new Date().toISOString(), sessionID,
      leases: [...new Set([...this.resources.map(resource => resource.name), ...leases])], done,
    };
    this.operations.set(id, operation);
    void done.then(() => this.operations.delete(id), () => this.operations.delete(id));
    try { fulfill(work()); } catch (error) { reject(error); }
    return done;
  };

  schedule(kind: string, delay: number, work: () => void | Promise<unknown>, leases: readonly string[] = []): ReturnType<typeof setTimeout> {
    if (!this.admitting) throw new Error('SAMS activation is closing');
    const timer = setTimeout(() => {
      this.timerFirings++;
      this.timers.delete(timer);
      if (!this.admitting) return;
      void this.run(kind, work, leases).catch(error => {
        if (!this.abort.signal.aborted) this.record('operation-failed', { owner: this.owner, kind, error: String(error) });
      });
    }, delay);
    this.timers.add(timer);
    return timer;
  }

  /** A synchronous function returning the same Promise on every invocation. */
  cleanup: Cleanup = () => {
    if (this.completion) return this.completion;
    // Close admission and abort in the same synchronous turn: live-guarded scheduler callers rely on that ordering.
    this.admitting = false;
    const began = performance.now();
    for (const release of this.registrations.splice(0).reverse()) {
      try { release(); } catch (error) { this.record('registration-close-failed', { owner: this.owner, error: String(error) }); }
    }
    // Cancellation precedes any join. No shutdown waiter depends on a host reload hook.
    this.abort.abort(new Error('SAMS activation disposed'));
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.ready = false;
    this.completion = this.drain(began);
    return this.completion;
  };

  private async closeResources(): Promise<void> {
    const errors: string[] = [];
    for (const resource of this.resources.splice(0).reverse()) {
      try { await resource.close(); } catch (error) { errors.push(`${resource.name}: ${String(error)}`); }
    }
    this.disposed = true;
    if (errors.length) throw new Error(errors.join('; '));
  }

  private async drain(began: number): Promise<void> {
    const pending = [...this.operations.values()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pending.map(operation => operation.done)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, this.drainMs); }),
    ]);
    if (timer) clearTimeout(timer);
    const residuals = [...this.operations.values()];
    if (residuals.length) {
      this.registry.retain(residuals, () => this.closeResources(), this.record);
      this.record('incomplete-drain', {
        owner: this.owner, elapsedMs: performance.now() - began,
        operations: residuals.map(({ done: _, ...identity }) => identity),
      });
    } else {
      try { await this.closeResources(); }
      catch (error) { this.record('resource-close-failed', { owner: this.owner, error: String(error) }); }
    }
    this.record('cleanup-returned', { owner: this.owner, residuals: residuals.length, elapsedMs: performance.now() - began });
  }
}
