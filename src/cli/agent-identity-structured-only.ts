#!/usr/bin/env bun
/**
 * Private CP-060 Rev12 candidate structured-only CLI.
 *
 * It intentionally exposes no semantic, snapshot, federation, documentary,
 * runtime-package, or Full command. The retired 485c3884... semantic digest is
 * historical evidence and is neither accepted nor read by this runner.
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
CP-060 structured-only assessment-key migration

Commands:
  inspect  --live
  plan     --live --output <absolute-new-plan.json>
  rehearse --plan <plan.json> --approved-plan-sha256 <sha256>
            --fixture-dir <absolute-dir-with-project-name.db-files>
            --result <absolute-new-result.json>
  apply    --live --writers-paused --plan <plan.json>
            --approved-plan-sha256 <sha256> --result <absolute-new-result.json>
  verify   --live --writers-paused --plan <plan.json> --approved-plan-sha256 <sha256>
            --expected <PENDING|APPLIED> --result <absolute-new-result.json>
  rollback --live --writers-paused --plan <plan.json>
            --approved-plan-sha256 <sha256> --result <absolute-new-result.json>

Production apply order is exactly:
  opencode-pr -> agentic-design -> context-management -> state-model
state-model is deliberately last. Pause only writers targeting the four project
databases during apply/verify (or rollback/verify); no continuous freeze is
required. Apply is idempotent by per-project PENDING/APPLIED/CONFLICT
classification: verified APPLIED projects are skipped, PENDING projects are
applied, and any CONFLICT stops. A stopped invocation may be rerun with a new
result path after the conflict is resolved; there is no one-shot prohibition.

The plan is the create-only row-level JSON recovery preimage for all 138 target
rows plus every captured Partner-Opus, Partner-GPT, and Fresh protected row.
No semantic digest, federation write, whole-DB hash, or Rev11 package authority
is part of this runner.
`.trim();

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

export function runStructuredOnlyCli(
  argv: readonly string[],
  io: StructuredOnlyCliIo = DEFAULT_IO,
): unknown {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.write(STRUCTURED_ONLY_CLI_HELP);
    return { command: 'help' };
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
