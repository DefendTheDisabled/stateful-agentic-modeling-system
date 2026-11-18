/** CP-stm-126 C9: the model-visible text of `sams_assessment` (description and argument descriptions), single-homed. */

export const ASSESSMENT_DESCRIPTION = 'Record, correct or delete agent assessments: the session_agents rows that accompany a Session '
  + 'Performance entry. record takes one item per assessed agent and task type. Give assessed_session_id, the session where '
  + "that agent did the work (the Task's session, or the director's own for its own work), and SAMS reads which model did the "
  + 'work there and stores it with the row. The result gives each row\'s ID and that model, or mixed or unknown with the '
  + 'reason. Recording the same director session, agent, task type and assessed session again returns the existing row. '
  + 'correct changes fields of a row by id, and reads the model again when its agent or assessed session changes; delete '
  + 'removes a row by id. Both take a reason. Ordinary sams_sql writes do not reach this table.';

export const ASSESSMENT_ARGS = {
  action: 'record, correct or delete.',
  assessments: 'record only: 1-20 items, one per assessed agent per task type per assessed session.',
  session_id: "The director's session the assessment belongs to.",
  assessed_session_id: 'The session where the assessed agent did the work; omit only when nobody named it.',
  agent_id: 'The exact agent ID that ran in the assessed session, as the director tasked it — for example associate-gpt for '
    + 'a v1 agent, associate for a v2 role; not a display name or an agent:model label.',
  agent_role: 'As in the session_agents table.',
  quality_rating: 'As in the session_agents table.',
  task_type: 'As in the session_agents table.',
  task_description: 'As in the session_agents table.',
  notes: 'As in the session_agents table.',
  id: 'The row to correct or delete; sams-schema pattern 9 finds it.',
  reason: 'Why the row is corrected or deleted.',
} as const;
