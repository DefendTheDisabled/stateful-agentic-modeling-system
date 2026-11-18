// Author: Partner-GPT 2026-10-25T03:02-05:00 — feasibility only, not a SAMS v2 port.
// Template: materialized beneath packet/src without changing baseline SAMS source.
import { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as realSamsGraph from '../plugin/index.js';
import { loadBaseInstructions } from '../prompts/loader.js';
import { realm, record, moduleEvaluation } from './realm.js';
import { nativeSmoke } from './native.js';

record('probe-evaluation', { file: import.meta.url, moduleEvaluation });

export default Plugin.define({
  id: 'sams-spike',
  async setup(ctx) {
    const began = performance.now();
    const directory = ctx.location.directory;
    const activation = crypto.randomUUID();
    const before = realm.active.get(directory) ?? null;
    const variantFile = join(directory, '.spike-variant.json');
    const variant = existsSync(variantFile) ? JSON.parse(readFileSync(variantFile, 'utf8')) : {};
    record('setup-start', { directory, activation, before, variant, moduleEvaluation });
    try {
      const native = await nativeSmoke(directory);
      const prompt = loadBaseInstructions();
      if (!prompt.includes('SAMS') || typeof realSamsGraph.initializePlugin !== 'function') {
        throw new Error('Real SAMS graph/prompt failed to load');
      }
      await ctx.tool.transform((tools) => tools.add({
        name: 'sams_spike_echo', description: 'Echo a synthetic CP107 feasibility marker; no user state is read or changed.',
        input: variant.schema === 'loose'
          ? z.object({ marker: z.string() }).passthrough()
          : z.object({ marker: z.string() }).strict(),
        ...(variant.direct === false ? {} : { options: { codemode: false } }),
        async execute(input, call) {
          const unknown = Object.keys(input).filter((key) => key !== 'marker');
          const status = unknown.length ? 'UNKNOWN_PARAMETER' : 'OK';
          record('execute', { directory, activation, input, unknown, status, call: call.id, session: call.sessionID });
          return { content: JSON.stringify({ status, marker: input.marker, unknown }) };
        },
      }));
      realm.active.set(directory, activation);
      record('setup-ready', {
        directory, activation, before, moduleEvaluation, variant, native,
        bun: Bun.version, executable: process.execPath, app: ctx.app,
        rootPackageJson: existsSync(resolve(import.meta.dir, '../../package.json')),
        rootTsconfig: existsSync(resolve(import.meta.dir, '../../tsconfig.json')),
        zodAlone: {
          validAccepted: z.object({ marker: z.string() }).strict().safeParse({ marker: 'control' }).success,
          unknownRefused: !z.object({ marker: z.string() }).strict().safeParse({ marker: 'control', markre: 'typo' }).success,
        },
        promptBytes: Buffer.byteLength(prompt), setupMs: performance.now() - began,
      });
      return async () => {
        record('cleanup-start', { directory, activation });
        if (realm.active.get(directory) === activation) realm.active.delete(directory);
        await Promise.resolve();
        record('cleanup-done', { directory, activation });
      };
    } catch (error) {
      record('setup-failure', { directory, activation, error: String(error), stack: error instanceof Error ? error.stack : null });
      throw error;
    }
  },
});
