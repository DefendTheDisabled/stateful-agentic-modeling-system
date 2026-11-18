import { join } from 'node:path';
import { GPU_DETECTION_SCHEMA, type DefaultSelectionFacts, type GpuDetectionRecord } from '../../src/embedding/default-selection.js';
import { createIsolatedTestDir } from './isolation-paths.js';
export const MACHINE = '1'.repeat(32);
export const BOOT = '11111111-1111-1111-1111-111111111111';
export const OLD_BOOT = '22222222-2222-2222-2222-222222222222';
export const device = (totalMiB = 16384, backend = 'CUDA', index = 0) =>
  ({ backend, index, name: null, vendor: null, deviceType: null, totalMiB });
export const record = (over: Partial<GpuDetectionRecord> = {}): GpuDetectionRecord => ({ schema: GPU_DETECTION_SCHEMA,
  machineId: MACHINE, devices: [device()], measuredAtMs: 1000, measuredBootId: OLD_BOOT, measuredBuild: 'b11811-dfeea520', ...over });
export const facts = (over: Partial<DefaultSelectionFacts> = {}): DefaultSelectionFacts => ({
  recordPath: join(createIsolatedTestDir('cp121-facts-'), 'gpu-detection.json'), machineId: MACHINE, bootId: BOOT,
  record: { state: 'no_measurement' }, lastCheck: null, ...over });
