/** CP-stm-085 B16: SQL witness shared by the two never-told critical selectors. */
export function meaningfulCriticalChangeSql(entryAlias: string, bound: string): string {
  return `(
    datetime(${entryAlias}.created_at) >= ${bound}
    OR EXISTS (
      SELECT 1 FROM state_history critical_history
      WHERE critical_history.state_entry_id = ${entryAlias}.id
        AND datetime(critical_history.created_at) >= ${bound}
        AND critical_history.old_value IS NOT critical_history.new_value
        AND (
          critical_history.field_changed IN ('content', 'epistemic_status')
          OR (critical_history.field_changed = 'injection_priority'
              AND critical_history.new_value = 'ALWAYS_LOADED')
          OR (critical_history.field_changed = 'foundational'
              AND critical_history.old_value IN ('0', 'false')
              AND critical_history.new_value IN ('1', 'true'))
        )
    )
  )`;
}
