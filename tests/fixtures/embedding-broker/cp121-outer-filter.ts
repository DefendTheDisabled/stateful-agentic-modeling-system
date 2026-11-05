/** Test process only: stack an unrelated all-thread filter before the worker freeze. */
import { cc } from 'bun:ffi';
import source from './cp121-outer-filter.c' with { type: 'file' };
const native = cc({ source, flags: ['-nostdlib'], symbols: { install_outer: { args: [], returns: 'int' } } });
export function installOuterFilter(): void {
  if (native.symbols.install_outer() !== 0) throw new Error('fixture_outer_filter_failed');
}
