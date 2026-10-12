/** CP-stm-084: shared eligibility; consumers keep their own ordering and limits. */
import { ENTRY_TYPES } from '../types.js';
import { COMPACT_SUMMARY_PASSTHROUGH_TOKENS } from '../constants.js';

export const PENDING_SUMMARY_WHERE = `json_extract(metadata, '$.compact_summary_source') = 'extractive'
  AND estimated_tokens > ${COMPACT_SUMMARY_PASSTHROUGH_TOKENS}
  AND invalid_at IS NULL
  AND type IN (${ENTRY_TYPES.map(() => '?').join(', ')})`;
