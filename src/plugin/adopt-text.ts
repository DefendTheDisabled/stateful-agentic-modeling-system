/**
 * Release item M (K-11): the single home of the agent-visible strings of sams_adopt, the
 * state-manager's fresh-adoption tool. The guard itself is src/migration/fresh-adoption.ts.
 */

export const ADOPT_DESCRIPTION = [
  "Adopt a new project: set its lifecycle from not_started to adopted, so SAMS serves normal state here from the next request, with no restart. This is the route for a project with no earlier state to bring in. A project with earlier state adopts through /state-migration instead.",
  "It changes nothing and says why when the lifecycle is anything other than exactly not_started, when the project already has state entries or a migration manifest, or when ACF state files (project-state.md, project-state-archive.md, agent-state.md, working-model.md, state-archive-index.md) are in the project folder. An already adopted project is reported as adopted and left unchanged. On success it writes one audit row.",
].join('\n');

export const ADOPT_ARGS = {
  classification: "fresh-no-legacy: the project has no earlier state that should become SAMS state, neither state files nor earlier sessions to import. This is your caller's confirmed classification; the tool checks files and the database, not intent.",
  reason: 'recorded in the audit row; for example who confirmed the project is new',
};

export const ADOPTED_NOTE = 'Adopted. Normal SAMS state is served from the next request; the project has no entries yet.';
