// Explicit child entry, not a Full-suite *.test.ts discovery target.
Reflect.set(globalThis, Symbol.for('cp107.h4.child'), true);
await import('./p1-cotenancy.test.js');
export {};
