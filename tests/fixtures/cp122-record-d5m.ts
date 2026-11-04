/** Manual capture entry: bun run test -- ./tests/fixtures/cp122-record-d5m.ts */
(globalThis as any)[Symbol.for('cp122-d5m-record')] = true;
await import('../embedding/cp122-d5m.test.js');
export {};
