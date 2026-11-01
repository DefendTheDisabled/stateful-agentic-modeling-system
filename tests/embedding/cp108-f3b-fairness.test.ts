/** CP-stm-108 G-F3B (8.2) deterministic controls, model-free: the fairness boundary and the admission caps for the
 * 8B realm's queue, at each U. The llama worker takes U items per dispatch in every class (2.3; supervisor queue
 * chunk = profile unitItems), and the realm uses the landed queue constants. A question's wait is computed, not
 * sampled: the items dispatched ahead of it, by class (multiply by the measured per-item time in the gate report).
 */
import { describe, expect, test } from 'bun:test';
import { BrokerQueue, type AdmissionRequest } from '../../src/embedding/broker/queue.js';
import { QUEUE_FOREGROUND_RESERVATION, QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND, QUEUE_GLOBAL_DEPTH_CAP,
  QUEUE_PER_CONNECTION_CAP } from '../../src/embedding/broker/constants.js';

const FAR = 1_000_000;
const realmQueue = (u: number) => new BrokerQueue({ globalCap: QUEUE_GLOBAL_DEPTH_CAP, foregroundReservation: QUEUE_FOREGROUND_RESERVATION,
  perConnectionCap: QUEUE_PER_CONNECTION_CAP, foregroundRunBeforeBackground: QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
  chunkItemsFor: () => u });
let seq = 0, cseq = 0;
// One connection per parent unless named: the per-connection cap (8) must not be what shapes an order arm.
const req = (serviceClass: 'foreground' | 'background', itemCount: number, parentId = `p${++seq}`, connectionId = `c${++cseq}`): AdmissionRequest =>
  ({ parentId, connectionId, serviceClass, itemCount, expiresAt: FAR, computeBudgetMs: FAR });

/** Run dispatches until `target` is dispatched; return what went ahead of it. */
function aheadOf(q: BrokerQueue, target: string): { fgItems: number; bgItems: number; bgUnits: number; fgUnits: number } {
  const out = { fgItems: 0, bgItems: 0, bgUnits: 0, fgUnits: 0 };
  for (let t = 0; t < 10_000; t++) {
    const { dispatch } = q.selectNext(t);
    if (dispatch === null) throw new Error('queue drained before the target');
    if (dispatch.parentId === target) return out;
    if (dispatch.serviceClass === 'foreground') { out.fgItems += dispatch.count; out.fgUnits++; }
    else { out.bgItems += dispatch.count; out.bgUnits++; }
    const r = q.chunkSucceeded(dispatch.parentId, Array.from({ length: dispatch.count }, () => new Float32Array(1)));
    if (r.kind === 'complete') q.release(dispatch.parentId);
  }
  throw new Error('target never dispatched');
}

describe.each([1, 2, 4])('CP108 G-F3B fairness boundary at U=%d (8 foreground units, then one background unit)', (u) => {
  test('a question behind eight foreground units meets one forced background unit', () => {
    const q = realmQueue(u);
    q.admit(req('background', 64));                               // a 64-item file parent: background backlog
    for (let i = 0; i < 8; i++) q.admit(req('foreground', u));    // eight foreground units of U items
    q.admit(req('foreground', 1, 'question'));
    expect(aheadOf(q, 'question')).toEqual({ fgItems: 8 * u, fgUnits: 8, bgItems: u, bgUnits: 1 });
  });
  test('behind sixteen foreground units it meets two', () => {
    const q = realmQueue(u);
    q.admit(req('background', 128));                              // a 128-item session parent
    for (let i = 0; i < 16; i++) q.admit(req('foreground', u, `f${i}`, `fc${i % 4}`));
    q.admit(req('foreground', 1, 'question', 'qc'));
    expect(aheadOf(q, 'question')).toEqual({ fgItems: 16 * u, fgUnits: 16, bgItems: 2 * u, bgUnits: 2 });
  });
  test('arriving with the counter already at eight and nothing ahead, it meets one', () => {
    const q = realmQueue(u);
    q.admit(req('background', 64, 'bg'));
    for (let i = 0; i < 8; i++) q.admit(req('foreground', 1, `w${i}`));
    // Run the eight writes only, leaving the forced background unit pending, then the question arrives.
    for (let t = 0; t < 8; t++) {
      const { dispatch } = q.selectNext(t);
      expect(dispatch?.serviceClass).toBe('foreground');
      q.chunkSucceeded(dispatch!.parentId, [new Float32Array(1)]); q.release(dispatch!.parentId);
    }
    q.admit(req('foreground', 1, 'question'));
    expect(aheadOf(q, 'question')).toEqual({ fgItems: 0, fgUnits: 0, bgItems: u, bgUnits: 1 });
  });
  test('CONTROL: with the counter below eight and nothing ahead, it meets none', () => {
    const q = realmQueue(u);
    q.admit(req('background', 64, 'bg'));
    for (let i = 0; i < 7; i++) q.admit(req('foreground', 1, `w${i}`));
    for (let t = 0; t < 7; t++) {
      const { dispatch } = q.selectNext(t);
      q.chunkSucceeded(dispatch!.parentId, [new Float32Array(1)]); q.release(dispatch!.parentId);
    }
    q.admit(req('foreground', 1, 'question'));
    expect(aheadOf(q, 'question')).toEqual({ fgItems: 0, fgUnits: 0, bgItems: 0, bgUnits: 0 });
  });
});

describe('CP108 G-F3B admission caps in the 8B realm (landed constants, per realm)', () => {
  test('a client fills its per-connection cap and is refused at the next; another client still gets in', () => {
    const q = realmQueue(1);
    for (let i = 0; i < QUEUE_PER_CONNECTION_CAP; i++) expect(q.admit(req('background', 64, `b${i}`, 'drain')).admitted).toBe(true);
    const over = q.admit(req('background', 64, 'b-over', 'drain'));
    expect(over.admitted).toBe(false);
    expect(!over.admitted && over.cause).toBe('per_connection_cap');
    expect(q.admit(req('foreground', 1, 'question', 'search')).admitted).toBe(true);
  });
  test('a full queue still admits a question by displacing background (the foreground reservation)', () => {
    const q = realmQueue(1);
    for (let i = 0; i < QUEUE_GLOBAL_DEPTH_CAP; i++) expect(q.admit(req('background', 64, `g${i}`, `c${i}`)).admitted).toBe(true);
    const question = q.admit(req('foreground', 1, 'question', 'search'));
    expect(question.admitted).toBe(true);
    expect(question.admitted && question.displaced.length).toBe(1);
    // CONTROL: background at a full queue is refused, not admitted by displacement.
    const more = q.admit(req('background', 64, 'g-over', 'c-over'));
    expect(more.admitted).toBe(false);
  });
});
