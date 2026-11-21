/**
 * Release item M (K-11): the single home of the agent-visible strings of sams_adopt, the
 * state-manager's fresh-adoption tool. The guard itself is src/migration/fresh-adoption.ts.
 */

export const ADOPT_DESCRIPTION = [
  "Adopt a project whose user has chosen to start SAMS empty: set its lifecycle from not_started to adopted, so SAMS treats the project as adopted from the next request, with no restart. A project with earlier state to bring in adopts through the /state-migration skill instead.",
  "It changes nothing and says why when the lifecycle is anything other than exactly not_started, when the project already has state entries or a migration manifest, or when ACF state files (project-state.md, project-state-archive.md, agent-state.md, working-model.md, state-archive-index.md) are in the project folder. These checks catch some signs of earlier state; they are not an inventory and do not replace the user's decision. An already adopted project is reported as adopted and left unchanged. On success it writes one audit row.",
].join('\n');

export const ADOPT_ARGS = {
  classification: "fresh-no-legacy: the user has decided to start SAMS empty here, with no earlier state to bring in, neither state files nor earlier sessions. Your caller relays that decision; the tool checks the files and the database for signs of earlier state, not the decision itself.",
  reason: "recorded in the audit row: the user's decision, as your caller relayed it",
};

export const ADOPTED_NOTE = "Adopted. From the next request SAMS treats this project as adopted, with no restart; it has no entries yet. A session keeps the instructions it started with, so tell your caller that its session's instructions still describe the project as not started; new sessions start with the normal instructions.";
