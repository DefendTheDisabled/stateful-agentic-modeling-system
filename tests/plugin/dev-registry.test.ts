/**
 * _dev-registry Pseudo-Project Registration Tests (CP-019, §8.6.6)
 *
 * Tests the _dev-registry directory registration as a pseudo-project
 * in federation.db during plugin initialization.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openFederation } from '../../src/core/federation.js';
import { registerDevRegistryPseudoProject } from '../../src/plugin/index.js';
import { DEV_REGISTRY_PROJECT_ID } from '../../src/constants.js';

let fed: Database;
let testDtdRoot: string;

beforeEach(() => {
  testDtdRoot = join(tmpdir(), `sams-devreg-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testDtdRoot, { recursive: true });
  fed = openFederation(testDtdRoot);
});

afterEach(() => {
  try { fed.close(); } catch { /* ignore */ }
  try { rmSync(testDtdRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('_dev-registry pseudo-project registration', () => {
  test('registers when _dev-registry directory exists', () => {
    const devRegDir = join(testDtdRoot, '_dev-registry');
    mkdirSync(devRegDir, { recursive: true });

    registerDevRegistryPseudoProject(fed, testDtdRoot);

    const project = fed.prepare("SELECT * FROM projects WHERE id = ?").get(DEV_REGISTRY_PROJECT_ID) as any;
    expect(project).toBeDefined();
    expect(project.name).toBe('DTD Dev Registry');
    expect(project.path).toContain('_dev-registry');
  });

  test('does not register when _dev-registry directory absent', () => {
    // No _dev-registry dir created
    registerDevRegistryPseudoProject(fed, testDtdRoot);

    const project = fed.prepare("SELECT * FROM projects WHERE id = ?").get(DEV_REGISTRY_PROJECT_ID);
    expect(project).toBeNull();
  });

  test('idempotent — second call does not duplicate', () => {
    const devRegDir = join(testDtdRoot, '_dev-registry');
    mkdirSync(devRegDir, { recursive: true });

    registerDevRegistryPseudoProject(fed, testDtdRoot);
    registerDevRegistryPseudoProject(fed, testDtdRoot);

    const count = fed.prepare("SELECT COUNT(*) as c FROM projects WHERE id = ?").get(DEV_REGISTRY_PROJECT_ID) as any;
    expect(count.c).toBe(1);
  });

  test('creates .state directory for file indexing', () => {
    const devRegDir = join(testDtdRoot, '_dev-registry');
    mkdirSync(devRegDir, { recursive: true });

    registerDevRegistryPseudoProject(fed, testDtdRoot);

    expect(existsSync(join(devRegDir, '.state'))).toBe(true);
  });

  test('DEV_REGISTRY_PROJECT_ID constant is dtd-dev-registry', () => {
    expect(DEV_REGISTRY_PROJECT_ID).toBe('dtd-dev-registry');
  });

  test('does not create .state if _dev-registry does not exist', () => {
    registerDevRegistryPseudoProject(fed, testDtdRoot);

    const devRegDir = join(testDtdRoot, '_dev-registry');
    expect(existsSync(join(devRegDir, '.state'))).toBe(false);
  });
});
