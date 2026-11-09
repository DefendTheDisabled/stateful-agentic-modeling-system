/**
 * CP-stm-126 v0.5.1: the frozen provider-route table at phase 1's derivation. An assessment recorded after cutover on an
 * imported v1 session reads `google/gateway-*` from the host; it is attributed to the same v2 key a v2-native session
 * gives, with the served key kept in `served_as`. Keys outside the table are left exactly as served.
 */
import { describe, expect, test } from 'bun:test';
import { derive } from '../../src/session/served-model.js';
import { PROVIDER_ROUTE_RENAMES, routeModelKey, servedModelKey } from '../../src/core/provider-routes.js';
import { executeAssessment } from '../../src/session/assessment.js';
import { createCp126Db, fixtureReader, reply } from '../fixtures/cp126.js';

const V1 = 'google/gateway-gemini-3.8-flash-high';
const V2 = 'google-gateway/gateway-gemini-3.8-flash-high';
const scope = { kind: 'named' as const, session: 'ses_a' };

describe('CP-stm-126 v0.5.1 provider routes at derivation', () => {
  test('the table maps only google/gateway-* to google-gateway/ with the same model ID', () => {
    for (const [from, to] of Object.entries(PROVIDER_ROUTE_RENAMES)) {
      expect(from.startsWith('google/gateway-')).toBe(true);
      expect(to).toBe(`google-gateway/${from.slice('google/'.length)}`);
    }
    expect(servedModelKey('google', 'gateway-gemini-3.8-flash-high')).toEqual({ key: V2, servedAs: V1 });
    expect(servedModelKey('google-gateway', 'gateway-gemini-3.8-flash-high')).toEqual({ key: V2, servedAs: null });
    expect(routeModelKey('google/gateway-gemini-3.1-pro-high')).toBe('google/gateway-gemini-3.1-pro-high');
    expect(routeModelKey('google/gemini-2.5-pro')).toBe('google/gemini-2.5-pro');
  });
  test('an imported v1 session and a v2-native session give the same key; only the imported one records served_as', () => {
    const imported = derive([reply('associate', V1, 10)], scope, 'associate', 100);
    const native = derive([reply('associate', V2, 10)], scope, 'associate', 100);
    expect(imported).toMatchObject({ basis: 'named', model: V2, served_as: { [V2]: [V1] } });
    expect(native).toMatchObject({ basis: 'named', model: V2 });
    expect(native.served_as).toBeUndefined();
  });
  test('one model under both provider IDs is one model (named); an unlisted second key is mixed', () => {
    expect(derive([reply('associate', V1, 10), reply('associate', V2, 20)], scope, 'associate', 100))
      .toMatchObject({ basis: 'named', model: V2, models: { [V2]: { messages: 2 } } });
    expect(derive([reply('associate', 'google/gateway-gemini-3.1-pro-high', 10), reply('associate', V2, 20)], scope, 'associate', 100))
      .toMatchObject({ basis: 'mixed', model: null });
  });
  test('sams_assessment records the v2 key for an imported session and keeps the served key in model_evidence', async () => {
    const db = createCp126Db();
    const result = await executeAssessment(db, fixtureReader({ ses_a: [reply('associate-gemini', V1, 5)] }),
      { action: 'record', assessments: [{ session_id: 'dir1', agent_id: 'associate-gemini', assessed_session_id: 'ses_a', quality_rating: 'high' }] },
      { session_id: 'sm', agent: 'state-manager', now: () => 1_000 });
    expect(result.text).toBe(`row 1: associate-gemini · ${V2} (named, 1 reply)`);
    const row = db.query('SELECT model, model_evidence FROM session_agents WHERE id = 1').get() as { model: string; model_evidence: string };
    expect(row.model).toBe(V2);
    expect(JSON.parse(row.model_evidence).served_as).toEqual({ [V2]: [V1] });
    db.close();
  });
});
