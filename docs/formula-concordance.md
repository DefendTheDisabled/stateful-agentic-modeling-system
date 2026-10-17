# SAMS v0.21.1 — Formula Concordance & Parameter Registry
Author: Principal-Partner 2026-03-13
Edited by: Partner-Opus 2026-10-13T20:50-05:00 — CP-stm-081 final: rank-credit spread corrected (≈ 0.017 at N = 10, audit D6); search's retrieval strength is clamped at distance 0 while Mode 1's is not (C9), the clamp covering the complete session-plus-calendar distance (re-audit R2)
Edited by: Partner-GPT 2026-10-13T22:35-05:00 — CP-stm-083 C3/C6: every project's own score and stored context, position-tied merge, file pipeline and source outcomes; CP-081 scoring and clamp retained
Edited by: Partner-GPT 2026-10-14T22:17-05:00 — scope older injection formulas to retained helpers; point current starts to the CP-stm-085 SPEC without changing search formulas or historical values
Edited by: Partner-GPT 2026-10-15T03:22-05:00 — integration-2 retains CP-stm-083's own-score search rules beside CP-stm-085's session-start scope; no numerical/body rewrite.
Edited by: Partner-Opus 2026-10-16T20:33-05:00 — CP-stm-087: B2c is the default search formula (coverage, IDF population, admission, L1 fallback); R0+F search entries scoped as the retained r0f/L1 pipeline

**Session-start scope (CP-stm-085).** The scored Tier-1/Tier-2 fill, content gate, MMR, per-tier cap and reintroduction applications below describe retained public helpers or older injection behavior, not the current automatic Mode-1 selector. The legacy injection scorer also now bounds retrieval strength and uses calendar fallback for an unavailable future chosen anchor; the old “Mode 1 is not clamped” comparison is historical. Current starts use the ranked index (SPEC §5.5), global representation yield (§6.4) and host-qualified start pipeline (§6.5 and §2.7). Existing search/activation applications are separate from that selector; this scope note neither rewrites CP-stm-081 search nor recertifies old example values or line numbers as current defaults.

**Search default (CP-stm-087).** `sams_search` runs the ranking family compiled as `SEARCH_RANKING_FAMILY` in `src/constants.ts`: `'b2c'` (B2c-0.5), selected by the CP-087 final test. The R0+F entries below (the search variant of `importance_score`, *final_score (R0+F search path)*, *RRF Score*, the cross-project merge's per-project R0 lists and confusable pairs 1 and 12) describe the retained R0 pipeline. It is still compiled: as the `'r0f'` option, and, without its importance list and credit, as L1, B2c's fallback when exhaustive gathering itself fails. It is not the default search formula. B2c's own formulas are under *final_score (B2c search)*, *Word coverage* and *IDF population* below. Mode 1, activation and file search are unchanged.

## Purpose
Single reference for every formula in SAMS, their canonical definitions, where they appear with different applications, and exact parameters. Resolves which definition is authoritative when the spec uses the same concept in multiple contexts.

## How to Use
Before implementing any formula, look it up here. The concordance shows the CANONICAL definition and all variant applications. If the spec seems to define the same formula differently in two places, this document resolves which is authoritative.

---

## Part 1: Formula Concordance

### Scoring Formulas

#### raw_base_score
- **Canonical definition**: `raw_base_score = 0.40 × blended_retrieval_strength + 0.20 × norm_storage_strength + 0.25 × norm_access_frequency + 0.15 × norm_times_derived`
- **Defined at**: §6.2 Relevance Scoring (L2466-2469)
- **Used in**: §6.2 (injection scoring), §6.5 (session start pipeline step 7)
- **Parameters**: `norm_storage_strength = MIN(storage_strength / 5.0, 1.0)`, `norm_access_frequency = MIN(access_utility_sum / 10.0, 1.0)`, `norm_times_derived = MIN(times_derived / 5.0, 1.0)`
- **Implementation note**: `blended_retrieval_strength` is dynamically computed per §7.4 + Subject Halo, NOT from stored `retrieval_strength` column. Score range: [0.0, 1.0].

#### base_score (Canonical — Injection Path)
- **Canonical definition**: `base_score = raw_base_score × content_gate × effective_confidence × status_multiplier × phase_boost`
- **Defined at**: §6.2 Phase-Aware Scoring Boost (L2618-2619)
- **Used in**: §6.5 (injection pipeline), §6.4 (budget fill as `relevance_score`)
- **Parameters**: All multipliers defined separately. When `current_phase` is NULL, `phase_boost = 1.0`. When no `user_prompt`, `content_gate = 1.0`.
- **Implementation note**: The full CTE pattern (`stability_base → stability_calc → subject_halo`) at L2636-2729 computes `base_score` in SQL — but `content_gate` is applied in application code as a pre-pass multiplier.

#### importance_score (R0+F search variant; not used by B2c or L1)
- **Canonical definition**: `importance_score = raw_base_score × phase_boost`
- **Defined at**: §6.2 (L2478)
- **Used in**: §5.2 step 3a as one of 3 RRF input sources
- **Parameters**: Excludes confidence, status_multiplier, and content_gate — these are applied once post-RRF (§5.2 step 6) to prevent double-counting.
- **Implementation note**: This is the search-path formula. Injection uses `base_score` (above). **Critical distinction** — see Confusable Pairs.

#### final_score (R0+F search path; the compiled r0f option)
- **Canonical definition**: `final_score = boosted_score × effective_confidence × status_multiplier` where `boosted_score = rrf_score × type_boost × negative_dampening × project_multiplier`
- **Defined at**: §5.2 step 6 (L2292)
- **Used in**: §5.2 step 8 (result ordering)
- **Parameters**: `type_boost` values per entry type (§5.2 step 3b). `project_multiplier` = 1.0 in every project's own pipeline; the cross-project merge adds no multiplier. `negative_dampening` = 1.0 when `negative_feedback_count` is 0, else 0.80 (count < 3), 0.70 (3-6) or 0.60 (≥ 7) (`applyNegativeDampening`, §7.4; the factors of *Storage Strength Dampening* below).
- **Implementation note**: Confidence × status applied exactly ONCE, post-RRF. Never inside `importance_score`.

#### RRF Score (R0+F; L1 without the importance list)
- **Canonical definition**: `rrf_score = Σ_sources (source_weight / (K_s + rank_in_source))`
- **Defined at**: §5.2 step 3a (L2254)
- **Used in**: §5.2 (search pipeline only — NOT injection)
- **Parameters**: K_FTS=60, K_VECTOR=40, K_IMPORTANCE=120 (retained after CP-stm-081 measured seven alternatives; SPEC Appendix B). All source_weights=1.0.
- **Implementation note**: Search path ONLY. Injection uses `base_score × content_gate`. High K flattens rank credit within each source (keyword ranks 1–10: 1/61 to 1/70, ≈ 0.002); the fused spread also depends on N (each list is 3N deep, `OVERFETCH_MULTIPLIER`) and on how many lists an entry is in: ≈ 0.017 at N = 10 for an entry in all three lists. Post-fusion multipliers reorder entries whose fused scores are close (SPEC Appendix B, *Score spread*).

#### Cross-project row score (Search Path merge)
- **Canonical definition**: merge each project's top N by its own final score descending, then scope position, then its own row order; return top N. No second RRF, discount, normalization or score-range assumption (CP-stm-083 DD3).
- **Defined at**: §5.4 (state), §5.9 (files), CP-stm-083 C1/C6.
- **Used in**: `hybridSearch`, `executeFileSearch`, `executeFileSearchAsync`. Named scope searches exactly the selected projects; all scope puts home first, then active registry UUIDs. Position breaks exact ties only.
- **Parameters**: each state's keyword/vector/importance lists use their existing K values and preferences. Remote importance uses the target's stored session counter, phase and `getDecayConfig(targetDb)` snapshot/legacy/constants, never the caller's context. Files use their own two-list RRF, `1/(60+r_keyword) + 1/(40+r_meaning)`, without state importance or a relevance threshold.
- **Implementation note**: every project's query-mode state rows support breakdowns (`project_multiplier: 1.0`) and the same admission gate. Metadata pages instead sort by `modified_at DESC`, then project ID, then entry ID; the internal timestamp key is not returned. A successful whole-query entry-ID lookup still returns before dispatch, without `sources`. Ordinary reported requests disclose per-project list outcomes in `sources`, not recall completeness. Both former remote keyword-only paths and public multiplier exports are retired.

#### final_score (B2c search, CP-stm-087 default)
- **Canonical definition**: `final = (0.5 x s + 0.5 x l) x P^0.5`, where `s = clip((cosine - 0.4) / 0.4, 0, 1)` (0 with no usable vector), `l` = the row's word coverage (0 when none), and `P = negative_dampened(type_boost) x effective_confidence x status_multiplier`.
- **Defined at**: CP-stm-087 Part B and the production design; `scoreExperiment` in `src/read/search-experiment.ts` (frozen from `e1060cb`); alpha is `B2C_ALPHA = 0.5` in `src/constants.ts`.
- **Used in**: `b2Search` in `src/read/search.ts`, every project's own pipeline in a cross-project search (merged by own final score, as CP-stm-083).
- **Admission**: `(cosine >= 0.57) OR physical keyword (FTS) match OR trigger match`. Coverage is its own signal and never admits a row.
- **Gathering**: exhaustive over every eligible row: an unbounded FTS match and vec0 KNN in blocks of at most 4,096 rows, not bounded lists; no importance list. Ties: final score descending, then the frozen evidence tie order. `total_matches` counts admitted rows.
- **Breakdown**: `fts_contribution`, `vector_contribution` and `importance_score_contribution` are null; the `cc` block carries s, b, l, alpha and the preference power.
- **Fallback**: a coverage-store problem keeps B2c on exact uncached coverage; only a failure of exhaustive acquisition itself (embedding, FTS or vector read) takes the frozen L1 fallback, with the same query vector.

#### Word coverage (B2c)
- **Canonical definition**: `coverage(row) = sum of idf(t) over query terms t in the row's tokens / sum of idf(t) over all query terms` (0 when the denominator is 0), `idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))`.
- **Defined at**: `src/read/search-coverage.ts` (byte-identical to `e1060cb`, sha256 `d0e18114...a37`): `queryTerms` (stop words, FTS control characters and operators removed, light stemming), `textTokens` over title, content, section, tags and triggers.
- **Computation**: from the word-match index (`search_cov_*`, `src/read/search-coverage-postings.ts`) for clean rows, with pending (dirty-marked) rows tokenized per query; or exact uncached tokenization of every relevant row. Both give identical values by construction.

#### IDF population (B2c)
- **Canonical definition**: N and df(t) are taken over P = the project's current rows (active type, `invalid_at IS NULL`), at call time, independent of the request's filters and of `include_archived`.
- **Implementation note**: retired rows returned under `include_archived` get coverage but never count in P. With no request filter and no archive inclusion P is the request's own row set; otherwise (any filter, or `include_archived`, whose rows may include retired ones) it is read as ids.

#### BM25 Normalization
- **Canonical definition**: `normalized_bm25 = tanh(-raw_bm25)`
- **Defined at**: §5.2 step 1b (L2221-2233)
- **Used in**: nothing: `normalizeBM25` (`read/search.ts`) has no production caller and supplies no `scoring_breakdown` field
- **Parameters**: SQLite lacks TANH: `(EXP(-2.0 * raw_bm25) - 1.0) / (EXP(-2.0 * raw_bm25) + 1.0)`. Raw BM25 is negative; negation produces [0, 1).
- **Implementation note**: Not used in ranking or in the breakdown: RRF uses keyword rank positions, and the breakdown's `fts_contribution` is `1 / (K_FTS + rank)`.

### Accessibility Formulas

#### stability (Hybrid Session-Based)
- **Canonical definition**: `stability = MAX(3.0, MIN(100.0, LN(access_utility_sum + 1) × 8.0 × (1 + 0.5 × TANH(MIN(avg_session_gap, 10.0) / 3.0))))`
- **Defined at**: §7.4 (L3628-3630), full SQL at §6.2 CTE `stability_base` (L2646-2654)
- **Used in**: §6.2 (scoring CTE), §7.4 (decay dynamics)
- **Parameters**: STABILITY_BASE=8.0, SPACING_BONUS_FACTOR=0.5, SPACING_NORMALIZATION=3.0, STABILITY_MIN=3.0, STABILITY_MAX=100.0, spacing_clamp=10.0
- **Implementation note**: TANH in SQLite: `(EXP(2*x) - 1) / (EXP(2*x) + 1)`. Spacing clamp prevents EXP overflow. When `access_utility_sum ≤ 1` or `avg_session_gap` IS NULL, spacing bonus = 0.

#### retrieval_strength (Dynamic)
- **Canonical definition**: `retrieval_strength = MAX(0.05, EXP(-effective_distance / stability))` in Mode 1 (`buildScoringCTE`); in search's importance list (`buildSearchCTE`) `MAX(0.05, EXP(-MAX(0, effective_distance) / stability))`, at most 1 (CP-stm-081 C9)
- **Defined at**: §7.4 (L3646), full SQL at §6.2 CTE `stability_calc` (L2662-2683)
- **Used in**: §6.2 (as `current_retrieval_strength` in the CTE — NOT the stored column)
- **Parameters**: RS_FLOOR=0.05
- **Implementation note**: ALWAYS dynamically recomputed at scoring time. The stored `retrieval_strength` column is a diagnostic cache only. The search clamp exists because cross-project writes stored the originating project's session index: an index ahead of the counter can make the combined session-plus-calendar distance negative, and the unclamped value then grows without bound (about 1e115 measured), pinning an entry atop the importance list. The clamp covers the complete distance `CASE` (all three branches, `stability_calc` in `scoring/cte.ts`): such an entry has strength 1 while that distance is nonpositive, and calendar aging can restore decay before the counter passes the stored index (one session ahead with 31 days of calendar distance gives −1 + 0.3 · ln 32 ≈ +0.040, which decays). Mode 1 is unclamped (CP-stm-085 bounds its own); SPEC §6.2, *Search-path retrieval-strength cap*.

#### effective_distance (Hybrid Session+Calendar)
- **Canonical definition**: Three-branch CASE expression:
  - With session+useful data: `W_SESSION × (current_session_index - last_useful_accessed_session_index) + W_CALENDAR × LN(1 + days_since_useful_access)`
  - Session-tracked, no useful access: `W_SESSION × (current_session_index - created_session_index) + W_CALENDAR × LN(1 + days_since_creation)`
  - Pre-migration fallback: `W_SESSION × CEIL(days/1.0) + W_CALENDAR × LN(1 + days_since_access)`
- **Defined at**: §7.4 (L3632-3644), full SQL at §6.2 CTE `stability_calc` (L2663-2681)
- **Used in**: retrieval_strength computation
- **Parameters**: W_SESSION=1.0, W_CALENDAR=0.3, session_estimate_days_per_session=1.0

#### avg_session_gap (Rolling Average)
- **Canonical definition**: `avg_session_gap = ((n - 1) × avg_session_gap + session_gap) / n`
- **Defined at**: §7.4 (L3693)
- **Used in**: stability computation (spacing bonus)
- **Parameters**: Intra-session guard: only update when `current_session_index > last_useful_accessed_session_index`. Multiple useful accesses in same session do NOT update spacing.
- **Implementation note**: Guards against same-session zero-gap corrupting the average.

### Confidence Formulas

#### effective_confidence (Laplace-Smoothed)
- **Canonical definition**: `effective_confidence = 0.95 × confidence + 0.025`
- **Defined at**: §6.2 (L2489), §7.4.1 (L3775)
- **Used in**: §6.2 (base_score), §5.2 step 6 (final_score), §6.11.2 (effective_activation)
- **Parameters**: laplace_smoothing_scale=0.95, laplace_smoothing_alpha=0.025. Bounds: [0.025, 0.975].
- **Implementation note**: Applied at SCORING TIME ONLY — stored `confidence` column reflects raw dynamics. Never stored.

#### Confidence REINFORCE
- **Canonical definition**: `new = old + (1 - old) × 0.15`
- **Defined at**: §7.4.1 (L3767)
- **Used in**: §4.2 step 11 (AUDN REINFORCE), §4.3 (similarity ≥ 0.92)
- **Parameters**: Rate = 0.15. Sets `confidence_source = 'bayesian'`.

#### Confidence Contradiction
- **Canonical definition**: `new = old × 0.5`
- **Defined at**: §7.4.1 (L3769)
- **Used in**: §4.1 sams_supersede (applied to old entry), §3.20 trigger `trg_validation_confidence_reduce`
- **Parameters**: Factor = 0.5. Multiple findings compound (two high-severity → 25%).

#### Confidence Merge
- **Canonical definition**: `new = mean(source_confidences) × 0.9`
- **Defined at**: §7.4.1 (L3771)
- **Used in**: §4.1 sams_merge step 5
- **Parameters**: Penalty = 0.9. Sets `confidence_source = 'derived'` (unless all sources are `explicit`).

#### Confidence Access (Testing Effect)
- **Canonical definition**: `new = old + (1 - old) × 0.02`
- **Defined at**: §7.4.1 (L3770)
- **Used in**: §7.4 (piggybacks on accessibility score update on retrieval)
- **Parameters**: Rate = 0.02. Tiny boost — prevents access alone from inflating confidence.

### Content Gate Formulas

#### sigmoid_gate
- **Canonical definition**: `sigmoid_gate(x) = 1.0 / (1.0 + EXP(-CONTENT_GATE_STEEPNESS × (x - CONTENT_GATE_CENTER)))`
- **Defined at**: §6.2 (L2569)
- **Used in**: §6.2 content_gate computation, §6.5 step 7
- **Parameters**: CONTENT_GATE_CENTER=0.35, CONTENT_GATE_STEEPNESS=12.0. Revert path: STEEPNESS=0.1 → approximately linear.

#### content_gate
- **Canonical definition**: `content_gate = MAX(sigmoid_gate(raw_gate), floor)` where floor = 0.40 (foundational) or 0.10 (non-foundational)
- **Defined at**: §6.2 (L2570-2573)
- **Used in**: §6.2 (base_score), §6.5 step 7 (injection pre-pass)
- **Parameters**: CONTENT_GATE_FOUNDATIONAL_FLOOR=0.40, CONTENT_GATE_DEFAULT_FLOOR=0.10. `raw_gate = cosine_similarity(entry_embedding, prompt_embedding)`.
- **Implementation note**: Computed in application code, NOT SQL. When no `user_prompt` or embeddings unavailable: `content_gate = 1.0`. When entry lacks embedding: use floor value. See §6.2 semantic availability rules 1-4.

### Budget & Selection Formulas

#### Subject Halo (blended_retrieval_strength)
- **Canonical definition**: `blended_RS = (1 - effective_beta) × entry_RS + effective_beta × max_subject_RS` when subject exists, else `entry_RS`
- **Defined at**: §6.2 Subject Halo (L2505-2509), SQL CTE at L2696-2705
- **Used in**: §6.2 (feeds into raw_base_score 0.40 weight)
- **Parameters**: HALO_BLEND_BETA=0.30 (< 7 entries), HALO_BLEND_BETA_DAMPENED=0.15 (≥ 7 entries), HALO_DAMPENING_THRESHOLD=7. Subject key = `(subject_type, subject_id)`.
- **Implementation note**: Uses DYNAMICALLY computed RS (not stored column). CTE `subject_halo` groups by composite `(subject_type, subject_id)`.

#### Subject Dampening (Budget Fill)
- **Canonical definition**: `subject_multiplier = SUBJECT_DAMPENING_FACTOR ^ (count - 1)` when count ≥ 2, else 1.0
- **Defined at**: §6.4 (L2909-2911), pseudocode at L2904-2911
- **Used in**: §6.4 budget fill (both MMR and greedy paths), §6.5 step 9
- **Parameters**: SUBJECT_DAMPENING_FACTOR=0.7. 3rd entry: 0.70, 4th: 0.49, 5th: 0.34. Set 1.0 to disable.
- **Implementation note**: Counts carry across partitions via seed. Entries with NULL subject exempt.

#### MMR Score
- **Canonical definition**: `mmr_score = λ × dampened_score - (1-λ) × max_cosine_sim(candidate, selected)`
- **Defined at**: §6.5 step 8 (L3082-3083), pseudocode at L2938-2943
- **Used in**: §6.4/§6.5 (per-partition injection diversity)
- **Parameters**: injection_diversity_lambda=0.7 (default). Pool size: max(20, 2 × budget/200).
- **Implementation note**: Per-PARTITION, not global. General partition seeded with phase selections. Eligibility: all candidates+seeds must have embeddings.

#### Phase Boost
- **Canonical definition**: Mode 1 (`buildScoringCTE`): `phase_boost = 1.3 IF (current_phase ∈ entry.tags via json_each() OR section = current_phase OR section LIKE current_phase || '/%') ELSE 1.0`. Search path (`buildSearchCTE`, `searchPhaseBoost`; CP-stm-081): a NULL, empty or whitespace-only phase gives 1.0; otherwise 1.3 when `tags` is a valid JSON array holding the phase as a text element, or `section` equals the phase, or `section` begins with the phase followed by `/` — compared as written and case-sensitively, with no wildcards; malformed tags give no tag match and do not prevent a section match.
- **Defined at**: §6.2 *Phase-Aware Scoring Boost* (Mode 1) and *Search-path phase match* (search path)
- **Used in**: §6.2 (base_score), §6.2 (importance_score), §6.4 (partition matching)
- **Parameters**: Phase boost multiplier = 1.3. Phase matching via `json_each()` (exact element match), NOT substring LIKE. The search path guards `json_each()` with `json_valid`/`json_type` and tests the section prefix with `instr`, not `LIKE`.

#### Epistemic Status Multiplier
- **Canonical definition**: verified=1.00, asserted=1.00, hypothesis=0.75, disputed=0.60, eliminated=0.25, superseded=0.10
- **Defined at**: §6.2 (L2548-2555)
- **Used in**: §6.2 (base_score), §5.2 step 6 (final_score), §6.11.2 (effective_activation)
- **Parameters**: Each value individually tunable (Appendix B).
- **Implementation note**: Compounds with `effective_confidence`. Disputed hypothesis (0.60 × ~0.50) ≈ 30% of verified high-confidence.

### Activation Formulas

#### activation_score
- **Canonical definition**: `activation_score = trigger_weight × trigger_match + keyword_weight × fts5_rank_normalized + semantic_weight × cosine_similarity + subject_activation_bonus`
- **Defined at**: §6.11.2 (L3432-3435)
- **Used in**: §6.11.2 → §6.11.3 (threshold check)
- **Parameters**: Phase 1 weights: trigger=0.6, keyword=0.4, semantic=0.0. `subject_activation_bonus` = 0.3. For subject-match entries: keyword_contribution = 0.0.

#### effective_activation
- **Canonical definition**: `effective_activation = activation_score × effective_confidence × status_multiplier`
- **Defined at**: §6.11.2 (L3470)
- **Used in**: §6.11.3 (threshold comparison: ≥ 0.65)
- **Parameters**: Activation threshold = 0.65. Uses same Laplace-smoothed confidence and status multipliers as scoring.

#### fts5_rank_normalized (Activation)
- **Canonical definition**: `fts5_rank_normalized = 1.0 / (1.0 + abs(fts_rank))`
- **Defined at**: §6.11.2 (L3445)
- **Used in**: §6.11.2 (activation scoring only)
- **Implementation note**: Different from BM25 normalization in search (§5.2 uses tanh). This is a simpler normalization for the activation path.

#### Novelty Gate
- **Canonical definition**: `novelty = 1.0 - max(cosine_similarity(candidate.embedding, e.embedding) for e in in_context_entries)`
- **Defined at**: §6.11.3 (L3492-3493)
- **Used in**: §6.11.3 (redundancy suppression: suppress when novelty < 0.15)
- **Parameters**: NOVELTY_GATE_THRESHOLD=0.85 (cosine sim ≥ 0.85 → suppress). Phase 1 degradation: exact-ID dedup only.

### Utility & Maintenance Formulas

#### Storage Strength Dampening (Negative Feedback)
- **Canonical definition**: `storage_strength *= dampening_factor` where factor = 0.80 (< 3 negatives), 0.70 (3-6), 0.60 (≥ 7)
- **Defined at**: §7.4 (L3743-3749)
- **Used in**: §7.4 (sams_rate_retrieval with useful_score < 0.1)
- **Parameters**: Thresholds: [3, 7]. Factors: [0.80, 0.70, 0.60].

#### Token Estimation
- **Canonical definition**: `estimated_tokens = ceil(char_count / 4)`
- **Defined at**: §4.2 step 4 (L1425)
- **Used in**: §4.2 (write pipeline), §6.4 (budget management)
- **Parameters**: Fixed ratio. Approximate — avoids model-specific tokenizer dependency.

#### TF-IDF (Tag Auto-Generation)
- **Canonical definition**: `term_specificity = log(total_entries / entries_containing_term)`, `score = tf × idf`
- **Defined at**: §4.2 step 5 (L1436-1449)
- **Used in**: §4.2 (write pipeline — auto-tag generation for entries with 0 agent-provided tags)
- **Parameters**: Uses `fts5vocab` table in 'col' mode. Top 3 by score. Only when ≥ 20 entries (< 20: frequency-based).

---

## Part 2: Confusable Pairs

| # | Pair | Concept A | Concept B | Key Difference |
|---|------|-----------|-----------|----------------|
| 1 | base_score vs importance_score | Injection path: `raw × content_gate × confidence × status × phase_boost` | Search path: `raw × phase_boost` only | Different formulas for different paths. Confidence/status applied post-RRF in search, pre-ranking in injection. |
| 2 | stored RS vs dynamic RS | `retrieval_strength` column on `state_entries` | Dynamically recomputed in `stability_calc` CTE | Scoring ALWAYS recomputes. Stored column is diagnostic cache only. Subject Halo uses dynamic RS. |
| 3 | per-partition MMR vs global MMR | MMR within each budget partition | MMR across all candidates before partitioning | Per-partition is correct. Global MMR could remove phase entries as "redundant" vs general entries. |
| 4 | access_count vs access_utility_sum | Simple increment counter on every access | Weighted sum: only incremented by `useful_score` via `sams_rate_retrieval` | `access_utility_sum` is used in scoring (norm_access_frequency). `access_count` is diagnostic only. |
| 5 | content_gate vs relevance gatekeeper | Sigmoid gate on cosine sim → attenuation [0.10-1.0] (injection path only) | Boolean exclude rule (search path only): `(sim IS NULL OR sim < T) AND keyword_match = 0 AND trigger_match = 0`, where `sim` is the true cosine `1 − d²/2` from vec0's L2 distance and T = 0.57 | Content gate attenuates (injection). Gatekeeper excludes (search). No foundational bypass of the gatekeeper; the injection path has no gatekeeper, and foundational entries get the content_gate floor there. |
| 7 | confidence vs epistemic_status | How certain: 0.0-1.0 continuous | What kind of claim: verified/asserted/hypothesis/disputed/eliminated/superseded | Orthogonal dimensions. High-confidence hypothesis ≠ medium-confidence verified fact. Both compound as multipliers. |
| 8 | BM25 norm (search) vs fts5_rank_normalized (activation) | `tanh(-raw_bm25)` → [0, 1) | `1.0 / (1.0 + abs(fts_rank))` → (0, 1] | Different normalization functions for different contexts. Search: tanh. Activation: reciprocal. |
| 9 | effective_confidence vs stored confidence | `0.95 × confidence + 0.025` (scoring time) | Raw `confidence` column (0.0-1.0) | Laplace smoothing applied at scoring time only, never stored. Bounds: [0.025, 0.975]. |
| 10 | avg_session_gap vs avg_access_spacing_days | Session-based spacing (primary) — inter-useful-access in session units | Calendar-based spacing (retained for backward compat) | `avg_session_gap` is used in stability formula. `avg_access_spacing_days` is diagnostic/fallback. |
| 11 | Mode 1 vs Mode 2 vs Mode 3 | Base injection at session start (system-selected, full content) | Activation notification mid-session (system-initiated, compact preview) | Agent-directed retrieval (agent-selected, full content) — three complementary injection modes. |
| 12 | RRF (R0+F search; B2c uses CC, see *final_score (B2c search)*) vs base_score × content_gate (injection) | Fusion of FTS5 rank + vec0 rank + importance rank | Statistical + content-gate weighting | Search uses multi-source rank fusion. Injection uses direct scoring. Never mix these paths. |
| 13 | trigger mode vs semantic/hybrid mode | FTS5 keyword match only (`activation_mode='trigger'`) | Embedding similarity included (`activation_mode='semantic'|'hybrid'`) | Subject-match alone CANNOT trigger in trigger mode (by design — Decision 46). Can trigger in semantic/hybrid. |
| 14 | Subject Halo vs Subject Dampening | Scoring boost: lifts all entries about active subjects into contention | Budget fill penalty: progressive dampening for 3rd+ entry per subject | Complementary: Halo expands candidate pool, Dampening diversifies selection. Different pipeline stages. |
| 15 | content_hash (AUDN) vs content_hash (injection_log) | SHA-256 of normalized content for write dedup | SHA-256 of normalized content for anti-feedback loop | Same normalization procedure (§4.3/§6.8): collapse whitespace, strip leading/trailing, remove timestamps. Different tables, different purposes. |
| 16 | superseded_by (search result) vs supersedes_id (stored column) | Result field on an invalidated `sams_search` result: the **current** replacement, found by walking replacements forward to a valid active-type tip; absent when not determined | Column on the **successor** naming the one entry it directly replaced | Opposite directions and different reach: `supersedes_id` is one backward link; `superseded_by` follows every link forward (and merge replacements) to the current entry. |
| 17 | B2c coverage vs FTS keyword match | Word coverage: IDF-weighted share of query terms in the row's five fields; a score signal only | Physical FTS match: an admission leg (with cosine >= 0.57 and trigger match) | Coverage never admits; FTS match never scores in B2c (keyword_b/BM25 is reported in the `cc` block but l = coverage). |

---

## Part 3: Parameter Registry

All parameters from Appendix B, grouped by the module that primarily uses them.

### Module 3: Database / Schema Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| page_size | 8192 | §3.1 | — | Set once before first schema creation |
| busy_timeout | 5000ms | §3.1 | LOW | SQLite PRAGMA |
| cache_size | -64000 (64MB) | §3.1 | LOW | SQLite page cache |
| mmap_size | 268435456 (256MB) | §3.1 | LOW | Memory-mapped I/O |
| journal_size_limit | 67108864 (64MB) | §3.1 | LOW | WAL size cap |
| embedding_dimensions | 768 | §3.9 | LOW | nomic-embed-text-v1.5 default |
| SESSION_INACTIVITY_THRESHOLD | 4h | §3.16 | MEDIUM | Session considered inactive after this |
| MERGE_PROTECTION_WINDOW | 48h | §4.7 | MEDIUM | Entries protected from merge after creation |
| retrieval_log_sample_rate | 1.0 | §3.4 | LOW | Retrieval event logging sampling |

### Module 4: Write Path Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| REINFORCE threshold | 0.92 cosine | §4.3 | HIGH | AUDN: exact-enough → REINFORCE |
| MERGE_SUGGESTED threshold | 0.75 cosine | §4.3 | MEDIUM | AUDN: similar → suggest merge |
| FTS5 fallback REINFORCE | 0.95 Jaccard | §4.3 | MEDIUM | When embeddings unavailable |
| FTS5 fallback MERGE | 0.60 Jaccard | §4.3 | MEDIUM | When embeddings unavailable |
| Pre-merge coherence threshold | 0.70 cosine | §4.1 | MEDIUM | sams_merge LOW_SOURCE_COHERENCE warning |
| Merge-eligible timeout | 30 days | §4.7 | MEDIUM | Protected → Merge-eligible → Prunable |
| confidence default | 0.8 | §4.4 | MEDIUM | Default for new entries |
| embedding_document_timeout_ms | 2000 | §4.5 | LOW | Circuit breaker for embedDocument() |
| embedding_query_timeout_ms | 200 | §4.5 | LOW | Circuit breaker for embedQuery() |

### Module 5: Read/Search Path Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| K_FTS (RRF K: FTS5) | 60 | §5.2, §5.4 | MEDIUM | Standard discrimination. Every project's own keyword list uses it; no cross-project discount (§5.4) |
| K_VECTOR (RRF K: vec0) | 40 | §5.2 | MEDIUM | Tighter — high cosine is strong signal |
| K_IMPORTANCE (RRF K: importance) | 120 | §5.2 | MEDIUM | Loosest — weak query-relevance predictor |
| FTS5 weight: title | 5.0 | §5.2 | MEDIUM | Strongest relevance signal |
| FTS5 weight: content | 1.0 | §5.2 | LOW | Baseline |
| FTS5 weight: section | 2.0 | §5.2 | LOW | Topical relevance |
| FTS5 weight: tags | 3.0 | §5.2 | MEDIUM | Curated classification |
| FTS5 weight: triggers | 4.0 | §5.2 | MEDIUM | Explicit activation phrases |
| Overfetch multiplier | 3× | §5.2 | LOW | Query 3× max_results per source |
| Relevance gatekeeper threshold T | 0.57 true cosine | §5.2, §6.2 | HIGH | Search path only. True cosine `1 − d²/2` from vec0's L2 distance (nomic-embed-text-v1.5, query as written); below T (or not measured) → exclude unless keyword or trigger match; no foundational bypass. Calibrated by CP-stm-080 (`Artifacts_Agents/evidence/cp080/CP-stm-080-calibration-evidence.md`) |
| INDEX_TOKEN_BUDGET | 3000 | §5.5 | LOW | Available-state index cap |
| Query timeout | 5000ms | §5.1 | LOW | sams_sql Layer 5 |
| Max rows returned | 1000 | §5.1 | LOW | sams_sql Layer 5 |

### Module 6: Scoring & Injection Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| raw_base_score weight: retrieval_strength | 0.40 | §6.2 | HIGH | Dominates Tier 2 auto-loading |
| raw_base_score weight: storage_strength | 0.20 | §6.2 | MEDIUM | |
| raw_base_score weight: access_frequency | 0.25 | §6.2 | MEDIUM | Utility-weighted (access_utility_sum) |
| raw_base_score weight: times_derived | 0.15 | §6.2 | LOW | |
| CONTENT_GATE_CENTER | 0.35 | §6.2 | HIGH | Sigmoid midpoint |
| CONTENT_GATE_STEEPNESS | 12.0 | §6.2 | MEDIUM | Sigmoid sharpness. 0.1 → ~linear |
| CONTENT_GATE_FOUNDATIONAL_FLOOR | 0.40 | §6.2 | HIGH | Prevents causal blindness |
| CONTENT_GATE_DEFAULT_FLOOR | 0.10 | §6.2 | HIGH | Non-foundational floor |
| Phase boost multiplier | 1.3 | §6.2 | MEDIUM | 1.0 = no boost |
| Tier 1 budget ratio | 0.40 × max_tokens | §6.4 | HIGH | Tier 1 vs Tier 2 balance |
| Tier 1 budget cap | 3000 tokens | §6.4 | MEDIUM | Prevents Tier 1 consuming all |
| PHASE_RESERVED_RATIO | 0.40 | §6.4 | MEDIUM | Fraction reserved for phase entries |
| injection_diversity_enabled | true | §6.5 | MEDIUM | MMR on/off |
| injection_diversity_lambda | 0.7 | §6.5 | MEDIUM | MMR λ: relevance vs diversity |
| SUBJECT_DAMPENING_FACTOR | 0.7 | §6.4 | MEDIUM | 3rd+ entry per subject |
| HALO_BLEND_BETA | 0.30 | §6.2 | MEDIUM | Standard blend (< 7 entries) |
| HALO_BLEND_BETA_DAMPENED | 0.15 | §6.2 | MEDIUM | Dampened blend (≥ 7 entries) |
| HALO_DAMPENING_THRESHOLD | 7 | §6.2 | MEDIUM | Entry count for dampening (>=) |
| subject_activation_bonus | 0.3 | §6.11.2 | MEDIUM | Score bonus for subject mention |

### Module 6.11: Activation Engine Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| Activation threshold | 0.65 | §6.11.3 | HIGH | effective_activation must exceed this |
| ACTIVATION_KEYWORD_WINDOW | 5 | §6.11.1 | MEDIUM | Recent user messages for term union |
| NOVELTY_GATE_THRESHOLD | 0.85 | §6.11.3 | MEDIUM | Cosine sim → suppress as redundant |
| ACTIVATION_NOTIFICATION_TOKEN_BUDGET | 300 | §6.11.3 | LOW | Per-notification token cap |
| ACTIVATION_OBSERVATION_THRESHOLD | 10 | §6.11.3 | LOW | Diagnostic warning threshold |
| ACTIVATION_IGNORE_WINDOW | 2 turns | §6.11.3 | LOW | Turns for ignore detection |
| SEMANTIC_CANDIDATE_LIMIT | 20 | §6.11.1 | MEDIUM | vec ANN candidates (semantic/hybrid) |
| Performance budget | 200ms | §6.11.5 | — | Hard constraint |
| Phase 1: trigger_weight | 0.6 | §6.11.2 | MEDIUM | |
| Phase 1: keyword_weight | 0.4 | §6.11.2 | MEDIUM | |
| Phase 2: trigger_weight | 0.3 | §6.11.2 | MEDIUM | |
| Phase 2: keyword_weight | 0.2 | §6.11.2 | LOW | |
| Phase 2: semantic_weight | 0.5 | §6.11.2 | HIGH | Dominates phase 2 |

### Module 7: State Lifecycle Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| W_SESSION | 1.0 | §7.4 | HIGH | Primary decay weight |
| W_CALENDAR | 0.3 | §7.4 | MEDIUM | Secondary decay weight |
| STABILITY_BASE | 8.0 | §7.4 | HIGH | Rescaled from 20.0 (days→sessions) |
| SPACING_BONUS_FACTOR | 0.5 | §7.4 | MEDIUM | Max spacing bonus |
| SPACING_NORMALIZATION | 3.0 | §7.4 | MEDIUM | 3 sessions = optimal gap |
| STABILITY_MIN | 3.0 | §7.4 | MEDIUM | ~3 sessions minimum |
| STABILITY_MAX | 100.0 | §7.4 | LOW | ~100 sessions maximum |
| RS_FLOOR | 0.05 | §7.4 | LOW | No entry disappears completely |
| spacing_clamp | 10.0 | §7.4 | NONE | TANH input clamp (lossless) |
| session_estimate_days_per_session | 1.0 | §7.4 | LOW | Pre-migration fallback |
| storage_strength: +retrieval | +0.1 | §7.4 | MEDIUM | Testing Effect increment |
| storage_strength: +reference | +0.2 | §7.4 | MEDIUM | Agent citation |
| storage_strength: +confirmed | +0.5 | §7.4 | MEDIUM | User confirmation |
| storage_strength cap | 5.0 | §7.4 | LOW | Prevents unbounded growth |
| REINFORCE rate (confidence) | 0.15 | §7.4.1 | MEDIUM | `(1-old) × 0.15` |
| Contradiction factor (confidence) | 0.5 | §7.4.1 | HIGH | `old × 0.5` |
| Merge penalty (confidence) | 0.9 | §7.4.1 | MEDIUM | `mean × 0.9` |
| Access boost (confidence) | 0.02 | §7.4.1 | LOW | `(1-old) × 0.02` |
| Explicit confirmation floor | 0.95 | §7.4.1 | LOW | max(old, 0.95) |
| laplace_smoothing_alpha | 0.025 | §7.4.1, §6.2 | LOW | Minimum effective confidence |
| laplace_smoothing_scale | 0.95 | §7.4.1, §6.2 | LOW | Confidence scaling |
| negative_dampening_thresholds | [3, 7] | §7.4 | LOW | Graduated neg feedback boundaries |
| negative_dampening_factors | [0.80, 0.70, 0.60] | §7.4 | LOW | Per tier |
| utility_threshold | 0.1 | §7.4 | LOW | Min useful_score for utility update |
| Defragmentation split threshold | 2000 tokens | §7.6 | LOW | Large entry split boundary |

### Module 7.5-7.6: Maintenance & Co-Activation Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| MAINTENANCE_INTERVAL | 20 sessions | §7.6.1 | LOW | Modulo trigger |
| MAINTENANCE_BUDGET_MS | 200 | §7.6.1 | LOW | Hard constraint |
| COACTIVATION_TTL_DAYS | 180 | §3.12, §7.6.1 | LOW | Co-activation pair pruning |
| base_coactivation_factor | 0.003 | §7.5.1 | LOW | Phase 2 scoring boost |
| coactivation_reference_count | 10 | §7.5.1 | LOW | Phase 2 normalization |
| max_coactivation_boost | 0.005 | §7.5.1 | LOW | Phase 2 cap |
| STALE_ENTRY_SESSION_THRESHOLD | 20 | §7.6.2 | LOW | Sessions for stale entry ID |
| FRAGMENT_ENTRY_COUNT_THRESHOLD | 5 | §7.6.2 | LOW | Min entries for frag candidate |
| FRAGMENT_AVG_TOKEN_THRESHOLD | 150 | §7.6.2 | LOW | Max avg tokens for frag candidate |

### Epistemic Status Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| status_multiplier: verified | 1.00 | §6.2 | LOW | |
| status_multiplier: asserted | 1.00 | §6.2 | LOW | |
| status_multiplier: hypothesis | 0.75 | §6.2 | LOW | |
| status_multiplier: disputed | 0.60 | §6.2 | LOW | |
| status_multiplier: eliminated | 0.25 | §6.2 | LOW | Minimal visibility for audit |
| status_multiplier: superseded | 0.10 | §6.2 | LOW | Near-invisible |

### Type Boost Parameters (Search Path)

| Entry Type | Boost | Spec Ref | Notes |
|------------|-------|----------|-------|
| working_model | 1.20 | §5.2 | Active understanding |
| decision | 1.15 | §5.2 | Architectural constraints |
| constraint | 1.15 | §5.2 | Active constraints |
| agent_state | 1.00 | §5.2 | Standard |
| project_state | 1.00 | §5.2 | Standard |
| observation | 1.00 | §5.2 | Standard |
| guide | 1.05 | §5.2 | Reusable patterns |
| todo | 0.90 | §5.2 | Lower injection priority |

### Tier Management Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| Promotion frequency threshold | 75% of last 20 sessions | §6.3 | MEDIUM | |
| Demotion timeout | 30 days | §6.3 | MEDIUM | |
| Resume-after-inactivity threshold | 14 days | §6.6 | LOW | Dormant-session scoring |
| Inactivity weight: retrieval_strength | 0.25 (from 0.40) | §6.6 | LOW | Inactivity adjustment |
| Inactivity weight: storage_strength | 0.35 (from 0.20) | §6.6 | LOW | Inactivity adjustment |

### Utility Feedback Parameters

| Parameter | Default | Spec Ref | Sensitivity | Notes |
|-----------|---------|----------|-------------|-------|
| Utility boost (high, ≥0.7) | +0.1 storage_strength | §7.4 | LOW | Standard Testing Effect |
| Utility boost (moderate, [0.4-0.7)) | +0.05 storage_strength | §7.4 | LOW | |
| Utility boost (marginal, [0.1-0.4)) | no change | §7.4 | LOW | |
| NEGATIVE_FEEDBACK_THRESHOLD | 0.3 | §3.19 | LOW | Below → increment negative_feedback_count |
