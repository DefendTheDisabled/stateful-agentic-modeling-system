#!/usr/bin/env bun
/**
 * Retired CP-060 Rev12 structured-only CLI.
 *
 * Production is APPLIED. Every executable route fails before parsing, reads,
 * database access, or artifact creation. A module-only callback retains only
 * disposable rehearsal regression coverage; it has no live route.
 */

import {
  STRUCTURED_ONLY_MIGRATION_ID,
  STRUCTURED_ONLY_PROJECT_ORDER,
  applyStructuredOnlyCohort,
  buildStructuredOnlyPlan,
  inspectStructuredOnlyCohort,
  readStructuredOnlyPlanFile,
  rehearseStructuredOnlyCohort,
  rollbackStructuredOnlyCohort,
  structuredOnlyFixturePaths,
  verifyStructuredOnlyCohort,
  writeStructuredOnlyPlanCreateOnly,
  type StructuredOnlyProjectName,
} from '../migration/agent-identity-structured-only.js';

export const STRUCTURED_ONLY_CLI_HELP = `
CP-060 Rev12 structured-only CLI — COMPLETED AND RETIRED

Production is APPLIED. Rev11 and Rev12 execution authorities are consumed.
Every inspect, plan, rehearsal, apply, verify, rollback, and production route is
permanently disabled. DO NOT rerun or roll back CP-060. Retained source and
artifacts are evidence or disposable module-level regression support only.
`.trim();

export const CP060_STRUCTURED_ONLY_RETIRED_MESSAGE =
  'CP-060 Rev12 is complete and APPLIED; structured-only execution authority is consumed. ' +
  'DO NOT rerun or roll back CP-060. Retained source and artifacts are evidence only.';

type CliCommand = 'inspect' | 'plan' | 'rehearse' | 'apply' | 'verify' | 'rollback';

interface ParsedCli {
  command: CliCommand;
  values: Map<string, string>;
  flags: Set<string>;
}

const COMMAND_OPTIONS: Record<CliCommand, { values: readonly string[]; flags: readonly string[] }> = {
  inspect: { values: [], flags: ['--live'] },
  plan: { values: ['--output'], flags: ['--live'] },
  rehearse: {
    values: ['--plan', '--approved-plan-sha256', '--fixture-dir', '--result'],
    flags: [],
  },
  apply: {
    values: ['--plan', '--approved-plan-sha256', '--result'],
    flags: ['--live', '--writers-paused'],
  },
  verify: {
    values: ['--plan', '--approved-plan-sha256', '--expected', '--result'],
    flags: ['--live', '--writers-paused'],
  },
  rollback: {
    values: ['--plan', '--approved-plan-sha256', '--result'],
    flags: ['--live', '--writers-paused'],
  },
};

function parseCli(argv: readonly string[]): ParsedCli {
  const command = argv[0];
  if (!command || !(command in COMMAND_OPTIONS)) {
    throw new Error(`Expected one structured-only command.\n${STRUCTURED_ONLY_CLI_HELP}`);
  }
  const typedCommand = command as CliCommand;
  const allowed = COMMAND_OPTIONS[typedCommand];
  const valueNames = new Set(allowed.values);
  const flagNames = new Set(allowed.flags);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (flagNames.has(token)) {
      if (flags.has(token)) throw new Error(`Duplicate flag ${token}`);
      flags.add(token);
      continue;
    }
    if (valueNames.has(token)) {
      if (values.has(token)) throw new Error(`Duplicate option ${token}`);
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${token}`);
      values.set(token, value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown option for ${typedCommand}: ${token}`);
  }
  for (const name of allowed.values) {
    if (!values.has(name)) throw new Error(`Missing required option ${name}`);
  }
  for (const name of allowed.flags) {
    if (!flags.has(name)) throw new Error(`Missing required flag ${name}`);
  }
  return { command: typedCommand, values, flags };
}

function requiredValue(parsed: ParsedCli, name: string): string {
  const value = parsed.values.get(name);
  if (!value) throw new Error(`Missing required option ${name}`);
  return value;
}

function summarizeInspection(projects: ReturnType<typeof inspectStructuredOnlyCohort>): unknown {
  return {
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER],
    state_model_last: STRUCTURED_ONLY_PROJECT_ORDER.at(-1) === 'state-model',
    projects: projects.map(project => ({
      project_name: project.project_name,
      project_uuid: project.project_uuid,
      db_path: project.db_path,
      schema_version: project.schema_version,
      source_count: project.source_rows.length,
      preexisting_target_count: project.expected_preexisting_target_count,
      protected_identity_counts: project.protected_identity_counts,
    })),
  };
}

export interface StructuredOnlyCliIo {
  write: (line: string) => void;
}

const DEFAULT_IO: StructuredOnlyCliIo = { write: line => console.log(line) };

function executeStructuredOnlyCliForInternalTest(
  argv: readonly string[],
  io: StructuredOnlyCliIo = DEFAULT_IO,
): unknown {
  if (argv[0] !== 'rehearse') {
    throw new Error('CP-060 internal test authority is limited to disposable rehearsal fixtures');
  }
  const parsed = parseCli(argv);

  if (parsed.command === 'inspect') {
    const projects = inspectStructuredOnlyCohort({ mode: 'live' });
    const summary = summarizeInspection(projects);
    io.write(JSON.stringify(summary, null, 2));
    return summary;
  }

  if (parsed.command === 'plan') {
    const plan = buildStructuredOnlyPlan({ mode: 'live' });
    const written = writeStructuredOnlyPlanCreateOnly(requiredValue(parsed, '--output'), plan);
    const summary = {
      command: 'plan',
      plan_path: written.path,
      plan_sha256: plan.sha256,
      source_rows: 138,
      recovery_scope: 'migration-and-protected-session_agents-rows',
    };
    io.write(JSON.stringify(summary, null, 2));
    return summary;
  }

  // Mutation/read commands validate mandatory live gates in parseCli before
  // reading a plan or opening any production database.
  const plan = readStructuredOnlyPlanFile(requiredValue(parsed, '--plan'));
  const approvedPlanSha256 = requiredValue(parsed, '--approved-plan-sha256');

  if (parsed.command === 'rehearse') {
    const result = rehearseStructuredOnlyCohort({
      plan,
      approvedPlanSha256,
      paths: structuredOnlyFixturePaths(requiredValue(parsed, '--fixture-dir')),
      resultPath: requiredValue(parsed, '--result'),
    });
    io.write(JSON.stringify({ command: 'rehearse', result_path: result.path, result_sha256: result.sha256 }));
    return result;
  }

  if (parsed.command === 'apply') {
    const result = applyStructuredOnlyCohort({
      plan,
      approvedPlanSha256,
      mode: 'live',
      writersPaused: true,
      resultPath: requiredValue(parsed, '--result'),
    });
    io.write(JSON.stringify({ command: 'apply', result_path: result.path, result_sha256: result.sha256 }));
    return result;
  }

  if (parsed.command === 'verify') {
    const expected = requiredValue(parsed, '--expected');
    if (expected !== 'PENDING' && expected !== 'APPLIED') {
      throw new Error('--expected must be exactly PENDING or APPLIED');
    }
    const verified = verifyStructuredOnlyCohort({
      plan,
      approvedPlanSha256,
      mode: 'live',
      expectedState: expected,
      writersPaused: true,
      resultPath: requiredValue(parsed, '--result'),
    });
    io.write(JSON.stringify({ command: 'verify', passed: verified.passed, state: verified.classification.state }));
    if (!verified.passed) throw new Error(`Structured-only verify failed: ${verified.classification.state}`);
    return verified;
  }

  const result = rollbackStructuredOnlyCohort({
    plan,
    approvedPlanSha256,
    mode: 'live',
    writersPaused: true,
    resultPath: requiredValue(parsed, '--result'),
  });
  io.write(JSON.stringify({ command: 'rollback', result_path: result.path, result_sha256: result.sha256 }));
  return result;
}

type StructuredOnlyInternalTestExecutor = (
  argv: readonly string[],
  io?: StructuredOnlyCliIo,
) => unknown;

/**
 * Module-only disposable-fixture authority. No argv or environment switch can
 * reach this callback, and it rejects every command except fixture rehearsal.
 */
export function withCp060StructuredOnlyInternalTestAuthority<T>(
  operation: (execute: StructuredOnlyInternalTestExecutor) => T,
): T {
  return operation(executeStructuredOnlyCliForInternalTest);
}

/** Permanently retired public execution surface. */
export function runStructuredOnlyCli(
  _argv: readonly string[],
  _io: StructuredOnlyCliIo = DEFAULT_IO,
): never {
  throw new Error(CP060_STRUCTURED_ONLY_RETIRED_MESSAGE);
}

function main(): void {
  try {
    runStructuredOnlyCli(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    process.exitCode = 1;
  }
}

if (import.meta.main) main();

// Preserve a concrete type reference in generated declarations without making
// any normal plugin/public API registration.
export type StructuredOnlyCliProjectName = StructuredOnlyProjectName;
