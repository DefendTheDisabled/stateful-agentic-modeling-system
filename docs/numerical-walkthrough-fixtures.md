# SAMS v0.21.1 — Numerical Walkthrough Fixtures
Author: Principal-Partner 2026-03-13T16:02
Edited by: Partner-GPT 2026-10-14T22:17-05:00 — label historical injection fixtures and locate current start contracts; preserve all precomputed inputs and outputs

**Session-start scope (CP-stm-085).** These precomputed v0.21.1 walkthroughs retain their original parameter values and outputs. They are historical fixture/reference material, not expected values for today's automatic Mode-1 composition or current configuration defaults. In particular, old scored fill, content-gate/MMR, cap and reintroduction examples do not specify the new start selector. Use SPEC §5.5 (ranked index), §6.4 (global representation yield) and §6.5/§2.7 (start pipeline/host delivery) for that contract. No frozen numerical vector is recomputed by this scope correction; unrelated formula/helper verification remains separate.

---

## Purpose

Pre-computed numerical walkthroughs for implementation verification. Each walkthrough traces specific inputs through SAMS formulas to expected outputs. Phase 0 converts these into test data (TypeScript objects + physical SQLite fixture).

All parameter values are from Appendix B of SPEC-SAMS v0.21.1. Intermediate values are shown to 4 decimal places. The golden dataset (Walkthrough 1) originated from GPT's v0.12.1 assessment but has been **fully recomputed** for v0.21.1 formulas: hybrid session-based decay, sigmoid content gate, dampened Subject Halo at ≥7 entries, STABILITY_BASE=8.0, STABILITY_MIN=3.0, STABILITY_MAX=100.0.

## How to Use

After implementing a formula or pipeline, run these inputs through your code and verify the outputs match. Mismatches indicate a bug in your implementation. The TypeScript appendix provides ready-to-copy test data objects.

**Implementation note**: SQLite lacks native TANH. Use the identity: `tanh(x) = (EXP(2*x) - 1) / (EXP(2*x) + 1)`. The TANH input is clamped to 10 via `MIN(avg_session_gap, 10.0)`.

---

## Walkthrough 1: Scoring Pipeline — 13-Entry Golden Dataset

### Scenario

- Civil litigation project, current_phase = `"discovery"`
- Prompt: `"prepare for upcoming depositions"`
- current_session_index = **25**
- Evaluation timestamp: `2026-03-06T12:00` UTC
- 13 synthetic entries with realistic access patterns

### 1.1 Input Data

| # | type | title | subject_type/id | epistemic_status | confidence | foundational | access_utility_sum | storage_strength | times_derived | created_session_index | last_useful_accessed_session_index | avg_session_gap | days_since_useful_access | cosine_to_prompt | tags |
|---|------|-------|-----------------|------------------|------------|-------------|-------------------|------------------|---------------|----------------------|-----------------------------------|-----------------|--------------------------|-----------------|------|
| 1 | decision | Motion strategy: file for summary judgment | matter/case-main | verified | 0.90 | 0 | 9.2 | 4.2 | 2 | 5 | 24 | 2.5 | 1.5 | 0.32 | strategy, motion-practice, summary-judgment |
| 2 | constraint | Discovery deadline: March 15, 2026 | matter/case-main | verified | 0.98 | 1 | 2.1 | 3.0 | 0 | 3 | 15 | 4.0 | 14.0 | 0.61 | discovery, deadline, schedule |
| 3 | observation | Opposing counsel tends to delay depositions | person/opposing-counsel-blake | asserted | 0.78 | 0 | 3.8 | 3.6 | 1 | 8 | 23 | 3.0 | 2.5 | 0.93 | discovery, depositions, opposing-counsel |
| 4 | working_model | Case theory: breach of contract with fraud overlay | matter/case-main | hypothesis | 0.86 | 1 | 16.5 | 5.0 | 5 | 2 | 24 | 1.5 | 1.0 | 0.28 | case-theory, pleadings, fraud |
| 5 | agent_state | Associate-Opus excels at cross-section consistency | agent/associate-opus | verified | 0.84 | 0 | 1.4 | 1.8 | 0 | 10 | 18 | 4.0 | 7.0 | 0.03 | agent-selection, review, consistency |
| 6 | project_state | Phase: discovery, approaching depositions | matter/case-main | verified | 0.92 | 0 | 6.5 | 4.0 | 3 | 6 | 25 | 2.0 | 0.0 | 0.88 | discovery, depositions, schedule |
| 7 | decision | Rejected arbitration — prefer jury trial | matter/case-main | verified | 0.88 | 0 | 0.8 | 2.4 | 1 | 4 | 6 | NULL | 28.0 | 0.06 | forum, trial-strategy, jury |
| 8 | observation | New: opposing expert report contains inconsistencies | matter/case-main | hypothesis | 0.62 | 0 | 0.0 | 1.2 | 0 | 25 | NULL | NULL | N/A (0.3 since creation) | 0.81 | discovery, expert, depositions |
| 9 | working_model | Damages model: lost profits + consequential | issue/damages-model | hypothesis | 0.83 | 0 | 12.0 | 4.8 | 4 | 3 | 22 | 1.5 | 3.0 | 0.18 | damages, economics, experts |
| 10 | constraint | Budget cap: $50K remaining for expert witnesses | matter/case-main | verified | 0.95 | 1 | 0.6 | 2.2 | 0 | 7 | 8 | NULL | 21.0 | 0.46 | budget, experts, discovery |
| 11 | observation | Witness list finalized for depositions | matter/case-main | asserted | 0.85 | 0 | 4.2 | 3.2 | 1 | 12 | 24 | 3.0 | 1.5 | 0.91 | discovery, depositions, witnesses |
| 12 | constraint | Judge prefers concise briefs under 20 pages | person/judge-martinez | verified | 0.92 | 0 | 2.5 | 2.8 | 0 | 9 | 20 | 5.5 | 5.0 | 0.15 | briefing, judge, procedure |
| 13 | todo | Privilege log needs updating before production | matter/case-main | asserted | 0.75 | 0 | 1.8 | 1.5 | 0 | 20 | 22 | 1.0 | 3.0 | 0.72 | discovery, privilege, production |

**Notes**:
- Entry #8 has no useful access; uses `created_session_index` fallback (created 0.3 days ago in current session)
- Entries #7 and #10 have only 1 useful access → `avg_session_gap = NULL` → spacing bonus = 0
- `foundational = 1` for entries #2, #4, #10 (constraints auto-flag; #4 is agent-flagged working_model)
- Entry #6 was usefully accessed in the current session (session_index = 25)

### 1.2 Step-by-Step Computation

#### Step A: Stability

Formula: `stability = MAX(3.0, MIN(100.0, LN(access_utility_sum + 1) × 8.0 × (1 + 0.5 × TANH(avg_session_gap / 3.0))))`
When `avg_session_gap IS NULL` or `access_utility_sum ≤ 1`: spacing bonus = 0.

| # | LN(aus+1) | TANH(gap/3) | spacing_bonus | stability |
|---|-----------|-------------|---------------|-----------|
| 1 | LN(10.2) = 2.3224 | TANH(0.8333) = 0.6823 | 0.5 × 0.6823 = 0.3412 | 2.3224 × 8.0 × 1.3412 = **24.9157** |
| 2 | LN(3.1) = 1.1314 | TANH(1.3333) = 0.8700 | 0.5 × 0.8700 = 0.4350 | 1.1314 × 8.0 × 1.4350 = **12.9888** |
| 3 | LN(4.8) = 1.5686 | TANH(1.0000) = 0.7616 | 0.5 × 0.7616 = 0.3808 | 1.5686 × 8.0 × 1.3808 = **17.3269** |
| 4 | LN(17.5) = 2.8622 | TANH(0.5000) = 0.4621 | 0.5 × 0.4621 = 0.2311 | 2.8622 × 8.0 × 1.2311 = **28.1899** |
| 5 | LN(2.4) = 0.8755 | TANH(1.3333) = 0.8700 | 0.5 × 0.8700 = 0.4350 | 0.8755 × 8.0 × 1.4350 = **10.0507** |
| 6 | LN(7.5) = 2.0149 | TANH(0.6667) = 0.5828 | 0.5 × 0.5828 = 0.2914 | 2.0149 × 8.0 × 1.2914 = **20.8163** |
| 7 | LN(1.8) = 0.5878 | NULL → 0 | 0 | 0.5878 × 8.0 × 1.0 = **4.7024** |
| 8 | LN(1.0) = 0.0000 | NULL → 0 | 0 | MAX(3.0, 0) = **3.0000** |
| 9 | LN(13.0) = 2.5649 | TANH(0.5000) = 0.4621 | 0.5 × 0.4621 = 0.2311 | 2.5649 × 8.0 × 1.2311 = **25.2623** |
| 10 | LN(1.6) = 0.4700 | NULL → 0 | 0 | 0.4700 × 8.0 × 1.0 = **3.7600** |
| 11 | LN(5.2) = 1.6487 | TANH(1.0000) = 0.7616 | 0.5 × 0.7616 = 0.3808 | 1.6487 × 8.0 × 1.3808 = **18.2113** |
| 12 | LN(3.5) = 1.2528 | TANH(1.8333) = 0.9502 | 0.5 × 0.9502 = 0.4751 | 1.2528 × 8.0 × 1.4751 = **14.7825** |
| 13 | LN(2.8) = 1.0296 | TANH(0.3333) = 0.3215 | 0.5 × 0.3215 = 0.1608 | 1.0296 × 8.0 × 1.1608 = **9.5608** |

#### Step B: Retrieval Strength (RS)

Formula: `RS = MAX(0.05, EXP(-effective_distance / stability))`
- When `last_useful_accessed_session_index IS NOT NULL`: `eff_dist = 1.0 × (25 - luas_idx) + 0.3 × LN(1 + days_since_useful_access)`
- When NULL but `created_session_index IS NOT NULL`: `eff_dist = 1.0 × (25 - created_idx) + 0.3 × LN(1 + days_since_creation)`

| # | sessions_since | days_since | session_component | calendar_component | eff_distance | EXP(-d/s) | RS |
|---|---------------|------------|-------------------|--------------------|-------------|-----------|-----|
| 1 | 25-24 = 1 | 1.5 | 1.0 × 1 = 1.0000 | 0.3 × LN(2.5) = 0.2749 | 1.2749 | EXP(-0.0511) | **0.9502** |
| 2 | 25-15 = 10 | 14.0 | 1.0 × 10 = 10.0000 | 0.3 × LN(15) = 0.8124 | 10.8124 | EXP(-0.8324) | **0.4353** |
| 3 | 25-23 = 2 | 2.5 | 1.0 × 2 = 2.0000 | 0.3 × LN(3.5) = 0.3758 | 2.3758 | EXP(-0.1371) | **0.8718** |
| 4 | 25-24 = 1 | 1.0 | 1.0 × 1 = 1.0000 | 0.3 × LN(2) = 0.2079 | 1.2079 | EXP(-0.0428) | **0.9581** |
| 5 | 25-18 = 7 | 7.0 | 1.0 × 7 = 7.0000 | 0.3 × LN(8) = 0.6238 | 7.6238 | EXP(-0.7585) | **0.4683** |
| 6 | 25-25 = 0 | 0.0 | 1.0 × 0 = 0.0000 | 0.3 × LN(1) = 0.0000 | 0.0000 | EXP(0) | **1.0000** |
| 7 | 25-6 = 19 | 28.0 | 1.0 × 19 = 19.0000 | 0.3 × LN(29) = 1.0102 | 20.0102 | EXP(-4.2554) | **0.0500** (floor) |
| 8 | 25-25 = 0 *(created)* | 0.3 | 1.0 × 0 = 0.0000 | 0.3 × LN(1.3) = 0.0787 | 0.0787 | EXP(-0.0262) | **0.9741** |
| 9 | 25-22 = 3 | 3.0 | 1.0 × 3 = 3.0000 | 0.3 × LN(4) = 0.4159 | 3.4159 | EXP(-0.1352) | **0.8736** |
| 10 | 25-8 = 17 | 21.0 | 1.0 × 17 = 17.0000 | 0.3 × LN(22) = 0.9273 | 17.9273 | EXP(-4.7679) | **0.0500** (floor) |
| 11 | 25-24 = 1 | 1.5 | 1.0 × 1 = 1.0000 | 0.3 × LN(2.5) = 0.2749 | 1.2749 | EXP(-0.0700) | **0.9324** |
| 12 | 25-20 = 5 | 5.0 | 1.0 × 5 = 5.0000 | 0.3 × LN(6) = 0.5375 | 5.5375 | EXP(-0.3746) | **0.6874** |
| 13 | 25-22 = 3 | 3.0 | 1.0 × 3 = 3.0000 | 0.3 × LN(4) = 0.4159 | 3.4159 | EXP(-0.3573) | **0.6993** |

#### Step C: Subject Halo

Group entries by `(subject_type, subject_id)` and find max RS per group:

| Subject Group | Entries | Count | max_RS | β (dampened?) |
|--------------|---------|-------|--------|---------------|
| matter/case-main | 1,2,4,6,7,8,10,11,13 | **9** | 1.0000 (#6) | **0.15** (≥7 → dampened) |
| person/opposing-counsel-blake | 3 | 1 | 0.8718 | 0.30 (standard) |
| agent/associate-opus | 5 | 1 | 0.4683 | 0.30 (standard) |
| issue/damages-model | 9 | 1 | 0.8736 | 0.30 (standard) |
| person/judge-martinez | 12 | 1 | 0.6874 | 0.30 (standard) |

Blended RS = `(1-β) × entry_RS + β × max_subject_RS`

| # | entry_RS | β | max_subj_RS | blended_RS |
|---|----------|---|-------------|------------|
| 1 | 0.9502 | 0.15 | 1.0000 | 0.85 × 0.9502 + 0.15 × 1.0000 = **0.9577** |
| 2 | 0.4353 | 0.15 | 1.0000 | 0.85 × 0.4353 + 0.15 × 1.0000 = **0.5200** |
| 3 | 0.8718 | 0.30 | 0.8718 | 0.70 × 0.8718 + 0.30 × 0.8718 = **0.8718** (sole entry) |
| 4 | 0.9581 | 0.15 | 1.0000 | 0.85 × 0.9581 + 0.15 × 1.0000 = **0.9644** |
| 5 | 0.4683 | 0.30 | 0.4683 | 0.70 × 0.4683 + 0.30 × 0.4683 = **0.4683** (sole entry) |
| 6 | 1.0000 | 0.15 | 1.0000 | 0.85 × 1.0000 + 0.15 × 1.0000 = **1.0000** |
| 7 | 0.0500 | 0.15 | 1.0000 | 0.85 × 0.0500 + 0.15 × 1.0000 = **0.1925** |
| 8 | 0.9741 | 0.15 | 1.0000 | 0.85 × 0.9741 + 0.15 × 1.0000 = **0.9780** |
| 9 | 0.8736 | 0.30 | 0.8736 | 0.70 × 0.8736 + 0.30 × 0.8736 = **0.8736** (sole entry) |
| 10 | 0.0500 | 0.15 | 1.0000 | 0.85 × 0.0500 + 0.15 × 1.0000 = **0.1925** |
| 11 | 0.9324 | 0.15 | 1.0000 | 0.85 × 0.9324 + 0.15 × 1.0000 = **0.9425** |
| 12 | 0.6874 | 0.30 | 0.6874 | 0.70 × 0.6874 + 0.30 × 0.6874 = **0.6874** (sole entry) |
| 13 | 0.6993 | 0.15 | 1.0000 | 0.85 × 0.6993 + 0.15 × 1.0000 = **0.7444** |

**Key observations**:
- `matter/case-main` has 9 entries → **dampened** β=0.15. In v0.12.1, β would be 0.30, causing even more halo leakage.
- Entries #7 and #10 (own RS = 0.0500) are rescued to 0.1925 by halo — a 3.85× lift, but dampened vs. the 0.30 blend they'd get under 6 entries.
- Single-entry subjects (#3, #5, #9, #12) get no halo benefit — blending with themselves is identity.

#### Step D: Normalized Components

| # | storage_strength | norm_storage | access_utility_sum | norm_access | times_derived | norm_derived |
|---|-----------------|-------------|-------------------|-------------|---------------|-------------|
| 1 | 4.2 | MIN(4.2/5, 1) = **0.8400** | 9.2 | MIN(9.2/10, 1) = **0.9200** | 2 | MIN(2/5, 1) = **0.4000** |
| 2 | 3.0 | **0.6000** | 2.1 | **0.2100** | 0 | **0.0000** |
| 3 | 3.6 | **0.7200** | 3.8 | **0.3800** | 1 | **0.2000** |
| 4 | 5.0 | **1.0000** | 16.5 | **1.0000** | 5 | **1.0000** |
| 5 | 1.8 | **0.3600** | 1.4 | **0.1400** | 0 | **0.0000** |
| 6 | 4.0 | **0.8000** | 6.5 | **0.6500** | 3 | **0.6000** |
| 7 | 2.4 | **0.4800** | 0.8 | **0.0800** | 1 | **0.2000** |
| 8 | 1.2 | **0.2400** | 0.0 | **0.0000** | 0 | **0.0000** |
| 9 | 4.8 | **0.9600** | 12.0 | **1.0000** | 4 | **0.8000** |
| 10 | 2.2 | **0.4400** | 0.6 | **0.0600** | 0 | **0.0000** |
| 11 | 3.2 | **0.6400** | 4.2 | **0.4200** | 1 | **0.2000** |
| 12 | 2.8 | **0.5600** | 2.5 | **0.2500** | 0 | **0.0000** |
| 13 | 1.5 | **0.3000** | 1.8 | **0.1800** | 0 | **0.0000** |

#### Step E: Raw Base Score

Formula: `raw_base = 0.40 × blended_RS + 0.20 × norm_storage + 0.25 × norm_access + 0.15 × norm_derived`

| # | 0.40×bRS | 0.20×nS | 0.25×nA | 0.15×nD | raw_base_score |
|---|----------|---------|---------|---------|----------------|
| 1 | 0.3831 | 0.1680 | 0.2300 | 0.0600 | **0.8411** |
| 2 | 0.2080 | 0.1200 | 0.0525 | 0.0000 | **0.3805** |
| 3 | 0.3487 | 0.1440 | 0.0950 | 0.0300 | **0.6177** |
| 4 | 0.3858 | 0.2000 | 0.2500 | 0.1500 | **0.9858** |
| 5 | 0.1873 | 0.0720 | 0.0350 | 0.0000 | **0.2943** |
| 6 | 0.4000 | 0.1600 | 0.1625 | 0.0900 | **0.8125** |
| 7 | 0.0770 | 0.0960 | 0.0200 | 0.0300 | **0.2230** |
| 8 | 0.3912 | 0.0480 | 0.0000 | 0.0000 | **0.4392** |
| 9 | 0.3494 | 0.1920 | 0.2500 | 0.1200 | **0.9114** |
| 10 | 0.0770 | 0.0880 | 0.0150 | 0.0000 | **0.1800** |
| 11 | 0.3770 | 0.1280 | 0.1050 | 0.0300 | **0.6400** |
| 12 | 0.2750 | 0.1120 | 0.0625 | 0.0000 | **0.4495** |
| 13 | 0.2978 | 0.0600 | 0.0450 | 0.0000 | **0.4028** |

**Raw base ranking**: #4(0.9858) > #9(0.9114) > #1(0.8411) > #6(0.8125) > #11(0.6400) > #3(0.6177) > #12(0.4495) > #8(0.4392) > #13(0.4028) > #2(0.3805) > #5(0.2943) > #7(0.2230) > #10(0.1800)

#### Step F: Content Gate (Sigmoid)

Formula: `sigmoid_gate(x) = 1 / (1 + EXP(-12 × (x - 0.35)))`
- Foundational: `content_gate = MAX(sigmoid, 0.40)`
- Non-foundational: `content_gate = MAX(sigmoid, 0.10)`

| # | cosine | foundational | -12×(cos-0.35) | EXP(...) | sigmoid | floor | content_gate |
|---|--------|-------------|----------------|----------|---------|-------|-------------|
| 1 | 0.32 | 0 | 0.36 | 1.4333 | 0.4110 | 0.10 | **0.4110** |
| 2 | 0.61 | 1 | -3.12 | 0.0441 | 0.9578 | 0.40 | **0.9578** |
| 3 | 0.93 | 0 | -6.96 | 0.0010 | 0.9990 | 0.10 | **0.9990** |
| 4 | 0.28 | 1 | 0.84 | 2.3164 | 0.3015 | 0.40 | **0.4000** ← floor! |
| 5 | 0.03 | 0 | 3.84 | 46.5255 | 0.0210 | 0.10 | **0.1000** ← floor! |
| 6 | 0.88 | 0 | -6.36 | 0.0017 | 0.9983 | 0.10 | **0.9983** |
| 7 | 0.06 | 0 | 3.48 | 32.4597 | 0.0299 | 0.10 | **0.1000** ← floor! |
| 8 | 0.81 | 0 | -5.52 | 0.0040 | 0.9960 | 0.10 | **0.9960** |
| 9 | 0.18 | 0 | 2.04 | 7.6906 | 0.1151 | 0.10 | **0.1151** |
| 10 | 0.46 | 1 | -1.32 | 0.2671 | 0.7892 | 0.40 | **0.7892** |
| 11 | 0.91 | 0 | -6.72 | 0.0012 | 0.9988 | 0.10 | **0.9988** |
| 12 | 0.15 | 0 | 2.40 | 11.0232 | 0.0832 | 0.10 | **0.1000** ← floor! |
| 13 | 0.72 | 0 | -4.44 | 0.0118 | 0.9883 | 0.10 | **0.9883** |

**Key observations**:
- Entry #4 (case theory, foundational, cosine 0.28): sigmoid gives 0.3015, but foundational floor lifts to 0.40. Without the floor, base_score would drop from 0.2490 to 0.1876 — a 25% reduction. The floor prevents causal blindness.
- Entries #5, #7, #12 (cosine ≤ 0.15): sigmoid collapses below 0.10 but the non-foundational floor rescues them to 0.10. They still score very low — the floor prevents total exclusion but doesn't inflate scores.
- The sigmoid transition is sharp: cosine 0.32 → gate 0.41, cosine 0.46 → gate 0.79. The mid-range is compressed as designed.

#### Step G: Effective Confidence, Status Multiplier, Phase Boost

| # | confidence | eff_conf (0.95×c+0.025) | epistemic_status | status_mult | tags contain "discovery"? | phase_boost |
|---|-----------|------------------------|------------------|------------|--------------------------|------------|
| 1 | 0.90 | **0.8800** | verified | 1.00 | No | 1.0 |
| 2 | 0.98 | **0.9560** | verified | 1.00 | Yes | **1.3** |
| 3 | 0.78 | **0.7660** | asserted | 1.00 | Yes | **1.3** |
| 4 | 0.86 | **0.8420** | hypothesis | **0.75** | No | 1.0 |
| 5 | 0.84 | **0.8230** | verified | 1.00 | No | 1.0 |
| 6 | 0.92 | **0.8990** | verified | 1.00 | Yes | **1.3** |
| 7 | 0.88 | **0.8610** | verified | 1.00 | No | 1.0 |
| 8 | 0.62 | **0.6140** | hypothesis | **0.75** | Yes | **1.3** |
| 9 | 0.83 | **0.8135** | hypothesis | **0.75** | No | 1.0 |
| 10 | 0.95 | **0.9275** | verified | 1.00 | Yes | **1.3** |
| 11 | 0.85 | **0.8325** | asserted | 1.00 | Yes | **1.3** |
| 12 | 0.92 | **0.8990** | verified | 1.00 | No | 1.0 |
| 13 | 0.75 | **0.7375** | asserted | 1.00 | Yes | **1.3** |

#### Step H: Final base_score and importance_score

`base_score = raw_base × content_gate × eff_conf × status_mult × phase_boost`
`importance_score = raw_base × phase_boost` (search path — no gate, no conf/status)

| # | raw_base | × gate | × eff_conf | × status | × phase | = base_score | importance_score |
|---|----------|--------|-----------|----------|---------|-------------|-----------------|
| 1 | 0.8411 | 0.4110 | 0.8800 | 1.00 | 1.0 | **0.3042** | 0.8411 |
| 2 | 0.3805 | 0.9578 | 0.9560 | 1.00 | 1.3 | **0.4530** | 0.4947 |
| 3 | 0.6177 | 0.9990 | 0.7660 | 1.00 | 1.3 | **0.6145** | 0.8030 |
| 4 | 0.9858 | 0.4000 | 0.8420 | 0.75 | 1.0 | **0.2490** | 0.9858 |
| 5 | 0.2943 | 0.1000 | 0.8230 | 1.00 | 1.0 | **0.0242** | 0.2943 |
| 6 | 0.8125 | 0.9983 | 0.8990 | 1.00 | 1.3 | **0.9480** | 1.0563 |
| 7 | 0.2230 | 0.1000 | 0.8610 | 1.00 | 1.0 | **0.0192** | 0.2230 |
| 8 | 0.4392 | 0.9960 | 0.6140 | 0.75 | 1.3 | **0.2619** | 0.5710 |
| 9 | 0.9114 | 0.1151 | 0.8135 | 0.75 | 1.0 | **0.0640** | 0.9114 |
| 10 | 0.1800 | 0.7892 | 0.9275 | 1.00 | 1.3 | **0.1713** | 0.2340 |
| 11 | 0.6400 | 0.9988 | 0.8325 | 1.00 | 1.3 | **0.6918** | 0.8320 |
| 12 | 0.4495 | 0.1000 | 0.8990 | 1.00 | 1.0 | **0.0404** | 0.4495 |
| 13 | 0.4028 | 0.9883 | 0.7375 | 1.00 | 1.3 | **0.3817** | 0.5236 |

### 1.3 Final Rankings

**Injection ranking** (by `base_score` DESC, `modified_at` DESC, `entry_id` ASC):

| Rank | # | Title | base_score | Key Factors |
|------|---|-------|-----------|-------------|
| 1 | 6 | Phase: discovery, approaching depositions | **0.9480** | High cosine (0.88), RS=1.0, phase boost |
| 2 | 11 | Witness list finalized for depositions | **0.6918** | High cosine (0.91), good RS, phase boost |
| 3 | 3 | Opposing counsel tends to delay depositions | **0.6145** | Highest cosine (0.93), phase boost |
| 4 | 2 | Discovery deadline: March 15, 2026 | **0.4530** | Foundational, high confidence (0.98), phase boost |
| 5 | 13 | Privilege log needs updating | **0.3817** | Good cosine (0.72), phase boost |
| 6 | 1 | Motion strategy: file for summary judgment | **0.3042** | Low cosine (0.32) crushes high raw score |
| 7 | 8 | Opposing expert report inconsistencies | **0.2619** | New entry, hypothesis penalty, but high cosine + phase boost |
| 8 | 4 | Case theory: breach of contract | **0.2490** | Highest raw (0.9858) but foundational floor (0.40) + hypothesis = heavy penalty |
| 9 | 10 | Budget cap: $50K for experts | **0.1713** | Old entry (RS=0.05), rescued by foundational floor + phase boost |
| 10 | 9 | Damages model: lost profits | **0.0640** | High raw but low cosine (0.18) + hypothesis = near-invisible |
| 11 | 12 | Judge prefers concise briefs | **0.0404** | Low cosine floor (0.10), no phase boost |
| 12 | 5 | Associate-Opus consistency | **0.0242** | Lowest cosine (0.03), irrelevant to depositions |
| 13 | 7 | Rejected arbitration | **0.0192** | Stale (RS floor), low cosine floor, no phase boost |

**Raw ranking vs final**: `[4,9,1,6,11,3,12,8,13,2,5,7,10]` → `[6,11,3,2,13,1,8,4,10,9,12,5,7]`

### 1.4 Analysis

1. **Sigmoid content gate works**: Entry #4 (case theory) has the highest raw score (0.9858) but drops to rank 8 due to low cosine similarity (0.28). The foundational floor (0.40) prevents it from disappearing entirely — without the floor it would score 0.1876 (rank 9). The sigmoid preserves causally relevant foundational entries while suppressing topically irrelevant non-foundational ones.

2. **Dampened halo limits leakage**: The `case-main` subject group has 9 entries, triggering β=0.15 dampening. Under the old β=0.30, entry #7 would have blended RS of 0.335 (vs 0.1925) and entry #10 would have 0.335 (vs 0.1925). Dampening reduces halo benefit by ~43% for stale entries.

3. **Session-based decay discriminates better**: Entry #7 (19 sessions since useful access) and #10 (17 sessions since useful access) both hit the RS floor (0.0500). Under calendar-day decay with STABILITY_BASE=20, they had higher RS values (0.135 and 0.223 respectively). Session-based decay with lower stability values produces sharper discrimination.

4. **Phase boost is decisive**: 7 of the top 9 entries have "discovery" in tags. The 1.3× phase boost compounds with content gate and confidence — the effective advantage is often 40-60% vs. untagged entries with similar raw scores.

5. **New entry handling**: Entry #8 (access_utility_sum=0, stability=3.0, created this session) has RS=0.9741. Despite zero history, high cosine (0.81) and phase boost keep it competitive at rank 7. The 14-day stability floor from v0.12.1 is replaced by a 3-session floor — new entries now decay faster if not rated useful.

---

## Walkthrough 2: Token Budget Fill — 20-Entry Partition Scenario

### Scenario

- MAX_INJECTION_TOKENS = 8000 (default)
- current_phase = `"implementation"`
- 3 Tier 1 entries + 17 Tier 2 entries
- injection_diversity_enabled = true, mmr_lambda = 0.7
- SUBJECT_DAMPENING_FACTOR = 0.7, PHASE_RESERVED_RATIO = 0.40

### 2.1 Tier 1 Entries

| # | title | estimated_tokens |
|---|-------|-----------------|
| T1 | Project identity: SAMS implementation | 200 |
| T2 | Core constraint: all tests must pass before merge | 150 |
| T3 | Working model summary | 350 |

**Tier 1 budget check**: `min(0.40 × 8000, 3000) = min(3200, 3000) = 3000`
Actual Tier 1 tokens: 200 + 150 + 350 = **700** (well within budget)

### 2.2 Tier 2 Entries (ranked by base_score DESC after full scoring)

All entries below have already been through the complete scoring pipeline (stability → RS → halo → raw → gate × conf × status × phase). Entries marked with `[impl]` have "implementation" in their tags.

| # | entry_id | title | subject | base_score | est_tokens | phase_match |
|---|----------|-------|---------|-----------|------------|------------|
| 1 | E-01 | Module 3: scoring pipeline design | module/scoring | 0.82 | 350 | [impl] ✓ |
| 2 | E-02 | Module 1: database schema setup | module/database | 0.78 | 300 | [impl] ✓ |
| 3 | E-03 | SQLite WAL mode configuration | tech/sqlite | 0.71 | 200 | |
| 4 | E-04 | Embedding provider interface spec | tech/embedding | 0.68 | 280 | |
| 5 | E-05 | Test framework: bun:test setup | tech/testing | 0.65 | 250 | |
| 6 | E-06 | Decision: use nomic-embed-text-v1.5 | tech/embedding | 0.62 | 220 | |
| 7 | E-07 | FTS5 trigger configuration | tech/sqlite | 0.58 | 180 | |
| 8 | E-08 | AUDN threshold calibration notes | module/scoring | 0.55 | 300 | |
| 9 | E-09 | Session lifecycle hook mapping | module/plugin | 0.52 | 270 | |
| 10 | E-10 | Content gate sigmoid parameters | module/scoring | 0.49 | 200 | |
| 11 | E-11 | Migration from markdown state files | module/migration | 0.46 | 350 | |
| 12 | E-12 | Phase boost implementation notes | module/scoring | 0.43 | 180 | |
| 13 | E-13 | Federation schema design | module/federation | 0.40 | 320 | |
| 14 | E-14 | Agent config file structure | module/plugin | 0.37 | 250 | |
| 15 | E-15 | Cross-project search fan-out | module/federation | 0.34 | 280 | |
| 16 | E-16 | Export format specification | module/export | 0.31 | 200 | |
| 17 | E-17 | MCP bridge transport options | module/bridge | 0.28 | 230 | |

### 2.3 Budget Computation

```
remaining_tokens = 8000 - 700 = 7300
phase_reserved = 7300 × 0.40 = 2920
general_budget = 7300 - 2920 = 4380
```

### 2.4 Partition 1: Phase-Reserved Fill

Phase-matching candidates: E-01 (0.82, 350 tok) and E-02 (0.78, 300 tok)

**MMR selection** (only 2 candidates, both fit):

Step 1: Select E-01 (highest score). subject_counts = {module/scoring: 1}. Tokens: 350.
Step 2: MMR score for E-02 = 0.7 × 0.78 - 0.3 × cosine_sim(E-02, E-01). Assume cosine_sim = 0.35 (different modules).
  MMR = 0.546 - 0.105 = 0.441 > 0 → select E-02. subject_counts = {module/scoring: 1, module/database: 1}. Tokens: 350 + 300 = 650.

**Partition 1 result**: E-01, E-02 selected. Tokens used: 650.
**Rollover**: 2920 - 650 = **2270** tokens roll to general partition.

### 2.5 Partition 2: General Fill

Budget: 4380 + 2270 rollover = **6650** tokens.
Candidates: E-03 through E-17 (15 entries), ordered by base_score DESC.
Seed selected (from Partition 1): E-01, E-02.
Initial subject_counts (from seeds): {module/scoring: 1, module/database: 1}

**MMR selection with subject dampening** (λ=0.7):

Top-2N pool: N ≈ 6650/200 ≈ 33, 2N = 66 (all 15 candidates qualify).

| Step | Candidate | base_score | subj_damp | dampened_score | max_sim_to_selected | MMR score | Tokens | Cum. Tokens | Action |
|------|-----------|-----------|-----------|---------------|-------------------|-----------|----|------|--------|
| 1 | E-03 | 0.71 | 1.00 (tech/sqlite: 0) | 0.7100 | sim(E-03, E-01)=0.25, sim(E-03, E-02)=0.30 → 0.30 | 0.7×0.71 - 0.3×0.30 = **0.407** | 200 | 200 | ✓ Select |
| 2 | E-04 | 0.68 | 1.00 (tech/embedding: 0) | 0.6800 | max_sim=0.28 | 0.7×0.68 - 0.3×0.28 = **0.392** | 280 | 480 | ✓ Select |
| 3 | E-05 | 0.65 | 1.00 (tech/testing: 0) | 0.6500 | max_sim=0.22 | 0.7×0.65 - 0.3×0.22 = **0.389** | 250 | 730 | ✓ Select |
| 4 | E-06 | 0.62 | 0.70 (tech/embedding: 1→2nd, no damp) | 0.6200 | max_sim=0.82 (to E-04, same subject!) | 0.7×0.62 - 0.3×0.82 = **0.188** | 220 | 950 | ✓ Select |
| — | E-07 | 0.58 | 0.70 (tech/sqlite: 1→2nd, no damp) | 0.5800 | max_sim=0.75 (to E-03) | 0.7×0.58 - 0.3×0.75 = **0.181** | — | — | Evaluated |
| — | E-08 | 0.55 | 0.70 (module/scoring: seed count 1→2nd) | 0.5500 | max_sim=0.70 (to E-01) | 0.7×0.55 - 0.3×0.70 = **0.175** | — | — | Evaluated |
| 5 | E-09 | 0.52 | 1.00 (module/plugin: 0) | 0.5200 | max_sim=0.20 | 0.7×0.52 - 0.3×0.20 = **0.304** | 270 | 1220 | ✓ Select (highest MMR) |
| 6 | E-07 | 0.58 | 1.00 (tech/sqlite: 2nd) | 0.5800 | max_sim=0.75 | 0.7×0.58 - 0.3×0.75 = **0.181** | 180 | 1400 | ✓ Select |
| 7 | E-11 | 0.46 | 1.00 (module/migration: 0) | 0.4600 | max_sim=0.18 | 0.7×0.46 - 0.3×0.18 = **0.268** | 350 | 1750 | ✓ Select (diversity wins) |
| 8 | E-08 | 0.55 | 0.70 (module/scoring: 2nd, still no damp) | 0.5500 | max_sim=0.70 | 0.7×0.55 - 0.3×0.70 = **0.175** | 300 | 2050 | ✓ Select |
| 9 | E-10 | 0.49 | **0.49** (module/scoring: 3rd→damp! 0.7^1) | 0.3430 | max_sim=0.65 | 0.7×0.343 - 0.3×0.65 = **0.045** | 200 | 2250 | ✓ Select (dampened) |
| 10 | E-13 | 0.40 | 1.00 (module/federation: 0) | 0.4000 | max_sim=0.15 | 0.7×0.40 - 0.3×0.15 = **0.235** | 320 | 2570 | ✓ Select |
| 11 | E-14 | 0.37 | 0.70 (module/plugin: 2nd) | 0.3700 | max_sim=0.55 | 0.7×0.37 - 0.3×0.55 = **0.094** | 250 | 2820 | ✓ Select |
| 12 | E-12 | 0.43 | **0.343** (module/scoring: 4th→damp! 0.7^2) | 0.1475 | max_sim=0.60 | 0.7×0.1475 - 0.3×0.60 = **-0.077** | — | — | ✗ Negative MMR, skip |
| 13 | E-15 | 0.34 | 0.70 (module/federation: 2nd) | 0.3400 | max_sim=0.78 (to E-13) | 0.7×0.34 - 0.3×0.78 = **0.004** | 280 | 3100 | ✓ Select (barely positive) |
| 14 | E-16 | 0.31 | 1.00 (module/export: 0) | 0.3100 | max_sim=0.12 | 0.7×0.31 - 0.3×0.12 = **0.181** | 200 | 3300 | ✓ Select |
| 15 | E-17 | 0.28 | 1.00 (module/bridge: 0) | 0.2800 | max_sim=0.10 | 0.7×0.28 - 0.3×0.10 = **0.166** | 230 | 3530 | ✓ Select |

Budget remaining after step 15: 6650 - 3530 = 3120 tokens. E-12 was skipped due to negative MMR (subject dampening + high similarity). Re-evaluate if budget remains.

E-12 re-evaluation: only candidate left, 180 tokens, fits budget. Despite negative MMR score, greedy fallback selects it since it's the only remaining entry.
Step 16: E-12 selected. Tokens: 3530 + 180 = 3710.

**Partition 2 result**: 15 entries selected, 3710 tokens used.

### 2.6 Final Selection Summary

| Partition | Entries | Tokens |
|-----------|---------|--------|
| Tier 1 | T1, T2, T3 | 700 |
| Phase-reserved | E-01, E-02 | 650 |
| General | E-03 through E-17 (all 15) | 3710 |
| **Total** | **20 entries** | **5060 / 8000** |

**Key observations**:
- All entries fit within budget. Rollover from underutilized phase partition (2270 tokens) prevented any budget waste.
- Subject dampening reduced E-10 from 0.49 to effective 0.343 (3rd module/scoring entry) and E-12 from 0.43 to 0.1475 (4th). E-12 even went negative in MMR but was rescued as the last remaining candidate.
- MMR reordering moved E-09 (module/plugin, score 0.52) ahead of E-07 (tech/sqlite, score 0.58) and E-08 (module/scoring, score 0.55) because E-09 had lower cosine similarity to already-selected entries — diversity over raw score.

---

## Walkthrough 3: AUDN Decision Engine — 5 Scenarios

### Scenario Setup

All scenarios use section = `"working-model/case-theory"`, type = `"working_model"`.
Existing entries in this section:
- **EX-1**: "Case theory: breach of contract with fraud overlay" (content_hash: `a1b2c3...`, cosine embedding stored)
- **EX-2**: "Alternative theory: pure breach without fraud" (content_hash: `d4e5f6...`, cosine embedding stored)

### 3.1 Scenario 1: Exact Hash Match → REINFORCE

**Input**: Agent writes content identical to EX-1 (after normalization: whitespace collapsed, timestamps stripped).

```
Step 0: SHA-256(normalize(new_content)) = a1b2c3...
Query: SELECT * FROM state_entries WHERE content_hash = 'a1b2c3...' AND invalid_at IS NULL
Result: EX-1 found → exact match
```

**Decision**: **REINFORCE**
- No embedding computed (skipped — hash match short-circuits)
- `EX-1.times_derived += 1`
- `EX-1.storage_strength += 0.1` (Testing Effect)
- Confidence update: `new = 0.86 + (1 - 0.86) × 0.15 = 0.86 + 0.021 = 0.881`
- `write_audit_log`: action=`REINFORCE`, similarity=1.0, matched_entry_id=EX-1

### 3.2 Scenario 2: Near-Duplicate → REINFORCE (cosine ≥ 0.92)

**Input**: Agent writes "Case theory: contract breach with fraudulent concealment overlay" — similar but not identical.

```
Step 0: SHA-256(normalize(new_content)) = x7y8z9... (no hash match)
Step 1: Compute embedding for new content
Step 2: Compare to section candidates:
  cosine_sim(new, EX-1) = 0.94
  cosine_sim(new, EX-2) = 0.72
Step 3: Max similarity = 0.94 ≥ 0.92 threshold → REINFORCE
```

**Decision**: **REINFORCE** (against EX-1)
- Same side effects as Scenario 1 (increment times_derived, storage_strength, confidence update)
- `write_audit_log`: action=`REINFORCE`, similarity=0.94, matched_entry_id=EX-1

### 3.3 Scenario 3: Merge Candidate (0.75 ≤ cosine < 0.92)

**Input**: Agent writes "Case theory update: contract breach, focus shifted to negligent misrepresentation rather than fraud"

```
Step 0: SHA-256 → no hash match
Step 1: Compute embedding
Step 2: Compare:
  cosine_sim(new, EX-1) = 0.80
  cosine_sim(new, EX-2) = 0.65
Step 3: Max similarity = 0.80, in range [0.75, 0.92) → MERGE_SUGGESTED
```

**Decision**: **MERGE_SUGGESTED** — return to agent:
```json
{
  "action": "MERGE_SUGGESTED",
  "similar_entry": {
    "entry_id": "EX-1",
    "title": "Case theory: breach of contract with fraud overlay",
    "content_preview": "Case theory: breach of contract with fraud overlay...",
    "similarity": 0.80
  },
  "options": "Merge (sams_merge), supersede (sams_supersede), or force create (sams_write with skip_audn=true)"
}
```
- No state change occurs — `write_audit_log`: action=`NO_OP`
- Agent must decide: merge, supersede, or force-create

### 3.4 Scenario 4: Completely New (cosine < 0.75)

**Input**: Agent writes "Damages theory: punitive damages available under fraud claim if malice proven"

```
Step 0: SHA-256 → no hash match
Step 1: Compute embedding
Step 2: Compare:
  cosine_sim(new, EX-1) = 0.30
  cosine_sim(new, EX-2) = 0.25
Step 3: Max similarity = 0.30 < 0.75 → CREATE
```

**Decision**: **CREATE**
- New entry created with auto-assigned entry_id
- Embedding stored in `vec_state_entries`
- `content_hash` stored in `state_entries`
- `write_audit_log`: action=`CREATE`
- Default metadata applied per §4.4

### 3.5 Scenario 5: Merge Eligible — 3 Entries with High Mutual Similarity

**Setup**: Three entries about the same narrow topic, all pairwise cosine ≥ 0.70:
- F-1: "Expert witness: Dr. Smith's methodology questioned" (cosine F1↔F2: 0.82)
- F-2: "Expert witness: Dr. Smith's report has internal contradictions" (cosine F2↔F3: 0.75)
- F-3: "Expert witness: Dr. Smith's conclusions not supported by data" (cosine F1↔F3: 0.71)

**Merge eligibility check** (for `sams_merge` tool):
```
All pairwise cosines ≥ 0.70 → eligible for merge
Merge protection: none are within MERGE_PROTECTION_WINDOW (48h)
Merge generation: all are generation 0 → merged entry will be generation 1
```

**Merge execution** (`sams_merge([F-1, F-2, F-3])`):
1. Create new merged entry with synthesized content
2. Set `merge_generation = 1` on new entry
3. Confidence: `mean([conf_F1, conf_F2, conf_F3]) × 0.9` (merge penalty)
4. Source entries: `invalid_at = datetime('now')`, `write_audit_log`: action=`DELETE` for each
5. New entry: `write_audit_log`: action=`CREATE`
6. Lineage: `entry_lineage` records linking sources to merged entry

---

## Walkthrough 4: Activation Scoring — 3-Message Sliding Window

### Scenario

- current_session_index = 25, session turn counter = 3
- activation_mode = `"trigger"` (Phase 1 — FTS5 only)
- ACTIVATION_KEYWORD_WINDOW = 5
- ACTIVATION_THRESHOLD = 0.65
- 5 stored entries (all SEARCH_AVAILABLE, not eliminated/superseded)
- 3 user messages in this session so far

### 4.1 Messages and Sliding Window

| Turn | User Message |
|------|-------------|
| 1 | "We need to discuss the case theory" |
| 2 | "The defendant's motion is weak" |
| 3 | "Let's review our expert witness list" |

**Term extraction** (stop words removed, FTS5 sanitized):

| Turn | Extracted Terms |
|------|----------------|
| 1 | discuss, case, theory |
| 2 | defendant, motion, weak |
| 3 | review, expert, witness, list |

**Sliding window** (last 5 turns → all 3 turns included):
Activation terms (unioned): `{discuss, case, theory, defendant, motion, weak, review, expert, witness, list}`

FTS5 query: `discuss OR case OR theory OR defendant OR motion OR weak OR review OR expert OR witness OR list`

### 4.2 Stored Entries

| # | entry_id | title | triggers | tags | subject | confidence | fts_rank (from query) |
|---|----------|-------|----------|------|---------|------------|----------------------|
| A1 | se-101 | Case theory: breach of contract | ["case theory", "theory of the case"] | case-theory, pleadings | matter/case-main | 0.86 | -8.50 |
| A2 | se-102 | Motion to compel discovery responses | ["motion to compel"] | motion-practice, discovery | matter/case-main | 0.92 | -3.20 |
| A3 | se-103 | Expert witness: Dr. Smith qualifications | ["expert witness", "Dr. Smith"] | expert, witness, qualifications | person/dr-smith | 0.78 | -6.80 |
| A4 | se-104 | Billing summary for Q1 2026 | [] | billing, budget | matter/case-main | 0.90 | NULL (no FTS match) |
| A5 | se-105 | Defendant's corporate structure | ["defendant"] | defendant, corporate | org/defendant-corp | 0.85 | -2.10 |

### 4.3 Candidate Detection

**FTS5 candidates** (matched query, LIMIT 20):
A1 (rank -8.50), A3 (rank -6.80), A2 (rank -3.20), A5 (rank -2.10)
A4 has no FTS match → not an FTS candidate.

**Subject-match candidates**: Check if any detected subject appears in message text.
- "defendant" appears in messages → matches A5 (org/defendant-corp). But A5 already in FTS5 candidates.
- No other subject IDs detected in message text.

**Combined candidate set**: A1, A2, A3, A5 (4 candidates)

### 4.4 Awareness Gate

Check `injection_log WHERE session_id = current AND still_in_context = 1`:
- A1 (se-101) was injected at session start (Mode 1) → `still_in_context = 1` → **EXCLUDED**

Surviving candidates: **A2, A3, A5** (3 candidates)

### 4.5 Activation Scoring

Phase 1 weights: trigger_weight = 0.6, keyword_weight = 0.4, semantic_weight = 0.0

**trigger_match**: Case-insensitive substring match of each trigger phrase against full message window text:
- A2: triggers = ["motion to compel"]. Window text contains "motion" but NOT "motion to compel" → trigger_match = **0.0**
- A3: triggers = ["expert witness", "Dr. Smith"]. Window contains "expert witness" (turn 3: "expert witness list") → trigger_match = **1.0**
- A5: triggers = ["defendant"]. Window contains "defendant" (turn 2) → trigger_match = **1.0**

**fts5_rank_normalized**: `1.0 / (1.0 + abs(fts_rank))`
- A2: 1.0 / (1.0 + 3.20) = 1.0 / 4.20 = **0.2381**
- A3: 1.0 / (1.0 + 6.80) = 1.0 / 7.80 = **0.1282**
- A5: 1.0 / (1.0 + 2.10) = 1.0 / 3.10 = **0.3226**

**subject_activation_bonus**: Check if subject_id appears in message text:
- A2: subject=matter/case-main. "case-main" not in messages → bonus = **0.0**
- A3: subject=person/dr-smith. "dr-smith" not in messages → bonus = **0.0**
- A5: subject=org/defendant-corp. "defendant-corp" not in messages → bonus = **0.0**
  (Note: "defendant" matches the trigger but "defendant-corp" is not a substring match)

**activation_score = trigger_weight × trigger_match + keyword_weight × fts5_rank_normalized + subject_activation_bonus**

| # | trigger (0.6×) | keyword (0.4×) | subj_bonus | activation_score |
|---|---------------|---------------|------------|-----------------|
| A2 | 0.6 × 0.0 = 0.0000 | 0.4 × 0.2381 = 0.0952 | 0.0 | **0.0952** |
| A3 | 0.6 × 1.0 = 0.6000 | 0.4 × 0.1282 = 0.0513 | 0.0 | **0.6513** |
| A5 | 0.6 × 1.0 = 0.6000 | 0.4 × 0.3226 = 0.1290 | 0.0 | **0.7290** |

### 4.6 Effective Activation (× confidence × status)

| # | activation | eff_conf | status_mult | effective_activation | ≥ 0.65? |
|---|-----------|----------|-------------|---------------------|---------|
| A2 | 0.0952 | 0.8990 | 1.00 | 0.0952 × 0.8990 × 1.00 = **0.0856** | ✗ No |
| A3 | 0.6513 | 0.7660 | 1.00 | 0.6513 × 0.7660 × 1.00 = **0.4989** | ✗ No |
| A5 | 0.7290 | 0.8325 | 1.00 | 0.7290 × 0.8325 × 1.00 = **0.6069** | ✗ No |

**None cross the 0.65 threshold!** No activation fires this turn.

### 4.7 What-If: Turn 4

User says: "We need to discuss our expert witness Dr. Smith's deposition preparation"

New terms: {discuss, expert, witness, smith, deposition, preparation}
(Note: "Dr." removed as stop word, "Smith" retained)

Updated window (turns 1-4): all previous terms + new terms.

Re-scoring A3 with turn 4:
- trigger_match: "expert witness" still matches, "Dr. Smith" now matches too → trigger_match = **1.0** (already 1.0)
- Subject bonus: "dr-smith" — need to check case-insensitive: "smith" is in text but "dr-smith" may not be as a substring. Implementation-specific: if matching `subject_id = 'dr-smith'` against text "Dr. Smith", the dash may not match. Let's assume no match → bonus still 0.0.

But the FTS5 rank would improve substantially with the additional matching terms. Let's say new fts_rank = -12.5:
- fts5_rank_normalized = 1.0 / (1.0 + 12.5) = 0.0741

A3 score: 0.6 × 1.0 + 0.4 × 0.0741 + 0.0 = 0.6000 + 0.0296 = **0.6296**
Effective: 0.6296 × 0.7660 × 1.00 = **0.4823** — still below 0.65.

**This illustrates trigger-mode limitation**: Without semantic scoring (Phase 2), the 0.65 threshold is hard to reach without both trigger match AND strong keyword match. Phase 2 (semantic_weight=0.5) would add cosine similarity, making activation more sensitive.

### 4.8 Token Budget Check

If an activation HAD fired (e.g., A5 with effective_activation = 0.68):
- ACTIVATION_NOTIFICATION_TOKEN_BUDGET = ~300 tokens
- A5 notification: entry_id, title, type, confidence, ~50 char preview ≈ 60 tokens
- Fits within budget → surface notification

```xml
<sams:activation topic="defendant" entries="1" of_total="1" turn="3">
SAMS: 1 of 1 relevant entries shown. Use sams_get_state(id) or sams_search('defendant') to retrieve.
  - se-105: Defendant's corporate structure (observation, confidence: 0.85)
    Preview: "Defendant Corp is a Delaware LLC with three wholly-owned..."
</sams:activation>
```

---

## Walkthrough 5: Accessibility Dynamics — 10-Session Lifecycle

### Scenario

Trace **one entry** from creation through 10 sessions, showing all scoring column updates.

**Entry**: "Key witness: Jane Doe willing to testify about contract negotiations"
- type: `observation`, subject: `person/jane-doe`, epistemic_status: `asserted`
- Initial: storage_strength=0.5, access_utility_sum=0, confidence=0.80

### 5.1 Session-by-Session Trace

#### Session 1: Entry Written

```
sams_write → CREATE
storage_strength = 0.5 (initial)
access_utility_sum = 0.0
retrieval_strength = 1.0 (initial, stored diagnostic)
confidence = 0.80
avg_session_gap = NULL
last_useful_accessed_session_index = NULL
created_session_index = 1
negative_feedback_count = 0
```

**Stability**: LN(0+1) × 8.0 = 0 → floor = **3.0**
**RS** (computed at scoring time): session_distance = 0 → RS = **1.0000**

#### Session 2: Not Accessed

No retrieval or rating. All columns unchanged.

**RS** (if scored): session_distance = 2-1 = 1 (from created_session_index), days_since = 1.0
- eff_dist = 1.0 × 1 + 0.3 × LN(2) = 1.0 + 0.2079 = 1.2079
- RS = EXP(-1.2079 / 3.0) = EXP(-0.4026) = **0.6685**

#### Session 3: Accessed, useful_score = 0.8

```
sams_rate_retrieval(entry_id, useful_score=0.8)

1. useful_score ≥ 0.1 → increment access_utility_sum:
   access_utility_sum = 0.0 + 0.8 = 0.8

2. Update spacing (first useful access):
   last_useful_accessed_session_index = NULL → set to 3
   avg_session_gap = NULL (first useful access, no gap yet)

3. Storage strength boost (useful_score ≥ 0.7 → high tier):
   storage_strength = 0.5 + 0.1 = 0.6

4. Confidence update (access without reinforcement):
   confidence = 0.80 + (1 - 0.80) × 0.02 = 0.80 + 0.004 = 0.804

5. last_useful_accessed_at = 2026-03-03T12:00
```

**Post-Session 3 state**:
```
storage_strength = 0.6
access_utility_sum = 0.8
confidence = 0.804
avg_session_gap = NULL (only 1 useful access)
last_useful_accessed_session_index = 3
```

**Stability**: LN(0.8+1) × 8.0 × 1.0 = LN(1.8) × 8.0 = 0.5878 × 8.0 = **4.7024**
(No spacing bonus since avg_session_gap is NULL)

**RS** (if scored at session 3): session_distance = 0 → RS = **1.0000**

#### Session 4: Not Accessed

**RS** (if scored): session_distance = 4-3 = 1, days_since = 1.0
- eff_dist = 1.0 + 0.3 × LN(2) = 1.2079
- RS = EXP(-1.2079 / 4.7024) = EXP(-0.2569) = **0.7735**

#### Session 5: Accessed, useful_score = 0.3

```
sams_rate_retrieval(entry_id, useful_score=0.3)

1. useful_score ≥ 0.1 → increment:
   access_utility_sum = 0.8 + 0.3 = 1.1

2. Update spacing (2nd useful access, different session):
   session_gap = 5 - 3 = 2
   n = 1 (prior useful accesses derived from history)
   avg_session_gap = ((1-1) × NULL + 2) / 1 = 2.0
   last_useful_accessed_session_index = 5

3. Storage strength (useful_score in [0.1, 0.4) → marginal, no change):
   storage_strength = 0.6 (unchanged)

4. Confidence update:
   confidence = 0.804 + (1 - 0.804) × 0.02 = 0.804 + 0.00392 = 0.8079
```

**Post-Session 5 state**:
```
storage_strength = 0.6
access_utility_sum = 1.1
confidence = 0.8079
avg_session_gap = 2.0
last_useful_accessed_session_index = 5
```

**Stability**: LN(1.1+1) × 8.0 × (1 + 0.5 × TANH(2.0/3.0))
= LN(2.1) × 8.0 × (1 + 0.5 × 0.5828)
= 0.7419 × 8.0 × 1.2914
= 5.9352 × 1.2914 = **7.6645**

**RS** (at session 5): session_distance = 0 → RS = **1.0000**

#### Sessions 6-7: Not Accessed

**RS at session 7** (from last useful access at session 5): session_distance = 7-5 = 2, days_since = 2.0
- eff_dist = 1.0 × 2 + 0.3 × LN(3) = 2.0 + 0.3296 = 2.3296
- RS = EXP(-2.3296 / 7.6645) = EXP(-0.3039) = **0.7381**

#### Session 8: Not Accessed (continued decay)

**RS at session 8**: session_distance = 8-5 = 3, days_since = 3.0
- eff_dist = 1.0 × 3 + 0.3 × LN(4) = 3.0 + 0.4159 = 3.4159
- RS = EXP(-3.4159 / 7.6645) = EXP(-0.4458) = **0.6406**

#### Session 9: Accessed, useful_score = 0.9

```
sams_rate_retrieval(entry_id, useful_score=0.9)

1. access_utility_sum = 1.1 + 0.9 = 2.0

2. Update spacing (3rd useful access, different session):
   session_gap = 9 - 5 = 4
   n = 2 (prior useful accesses)
   avg_session_gap = ((2-1) × 2.0 + 4) / 2 = (2.0 + 4) / 2 = 3.0
   last_useful_accessed_session_index = 9

3. Storage strength (useful_score ≥ 0.7 → high tier):
   storage_strength = 0.6 + 0.1 = 0.7

4. Confidence update:
   confidence = 0.8079 + (1 - 0.8079) × 0.02 = 0.8079 + 0.003842 = 0.8117
```

**Post-Session 9 state**:
```
storage_strength = 0.7
access_utility_sum = 2.0
confidence = 0.8117
avg_session_gap = 3.0
last_useful_accessed_session_index = 9
```

**Stability**: LN(2.0+1) × 8.0 × (1 + 0.5 × TANH(3.0/3.0))
= LN(3.0) × 8.0 × (1 + 0.5 × 0.7616)
= 1.0986 × 8.0 × 1.3808
= 8.7890 × 1.3808 = **12.1355**

**RS** (at session 9): session_distance = 0 → RS = **1.0000**

#### Session 10: Score Computation (Final)

**Compute all scoring values at session 10** (1 session since last useful access, ~1.0 days):

```
Stability = 12.1355 (unchanged — stability is a function of stored columns)

eff_distance = 1.0 × (10 - 9) + 0.3 × LN(1 + 1.0)
            = 1.0 + 0.3 × 0.6931
            = 1.0 + 0.2079
            = 1.2079

RS = MAX(0.05, EXP(-1.2079 / 12.1355))
   = MAX(0.05, EXP(-0.0996))
   = MAX(0.05, 0.9052)
   = 0.9052
```

**Normalized components** (no subject halo — sole entry for person/jane-doe):
```
norm_storage = MIN(0.7 / 5.0, 1.0) = 0.1400
norm_access  = MIN(2.0 / 10.0, 1.0) = 0.2000
norm_derived = MIN(0 / 5.0, 1.0) = 0.0000
```

**raw_base_score**: 0.40×0.9052 + 0.20×0.1400 + 0.25×0.2000 + 0.15×0.0000
= 0.3621 + 0.0280 + 0.0500 + 0.0000 = **0.4401**

**Effective confidence**: 0.95 × 0.8117 + 0.025 = **0.7961**
**Status multiplier**: asserted → **1.00**

### 5.2 Lifecycle Summary Table

| Session | Event | storage_strength | access_utility_sum | avg_session_gap | stability | RS (if scored) | confidence |
|---------|-------|-----------------|-------------------|-----------------|-----------|---------------|------------|
| 1 | Written | 0.50 | 0.0 | NULL | 3.00 | 1.0000 | 0.800 |
| 2 | — | 0.50 | 0.0 | NULL | 3.00 | 0.6685 | 0.800 |
| 3 | Accessed (0.8) | 0.60 | 0.8 | NULL | 4.70 | 1.0000 | 0.804 |
| 4 | — | 0.60 | 0.8 | NULL | 4.70 | 0.7735 | 0.804 |
| 5 | Accessed (0.3) | 0.60 | 1.1 | 2.0 | 7.66 | 1.0000 | 0.808 |
| 6 | — | 0.60 | 1.1 | 2.0 | 7.66 | 0.8542 | 0.808 |
| 7 | — | 0.60 | 1.1 | 2.0 | 7.66 | 0.7381 | 0.808 |
| 8 | — | 0.60 | 1.1 | 2.0 | 7.66 | 0.6406 | 0.808 |
| 9 | Accessed (0.9) | 0.70 | 2.0 | 3.0 | 12.14 | 1.0000 | 0.812 |
| 10 | Score only | 0.70 | 2.0 | 3.0 | 12.14 | 0.9052 | 0.812 |

**Key observations**:
1. **Stability grows with useful access**: 3.0 → 4.7 → 7.7 → 12.1 over 3 useful accesses. Higher stability = slower decay.
2. **Spacing bonus matters**: When avg_session_gap increased from 2.0 to 3.0 (closer to the SPACING_NORMALIZATION=3.0 optimal), stability jumped from 7.66 to 12.14 — a 58% increase.
3. **Marginal access (0.3) contributes**: Even a useful_score of 0.3 adds to access_utility_sum and updates spacing, but doesn't boost storage_strength (marginal tier).
4. **Decay between sessions**: RS drops from 1.0 to 0.67 after just 1 idle session when stability is 3.0 (new entry), but only to 0.91 when stability is 12.1 (3 useful accesses). Well-established entries decay much more slowly.
5. **Confidence creeps upward**: 0.800 → 0.812 over 3 accesses via the tiny access boost (0.02 × remaining). This is intentional — pure access is weak positive evidence.

---

## Appendix: TypeScript Test Data

### Golden Dataset (Walkthrough 1)

```typescript
interface TestEntry {
  entry_id: string;
  type: string;
  title: string;
  content: string;
  section: string;
  subject_type: string | null;
  subject_id: string | null;
  epistemic_status: string;
  confidence: number;
  foundational: boolean;
  access_utility_sum: number;
  storage_strength: number;
  times_derived: number;
  created_session_index: number;
  last_useful_accessed_session_index: number | null;
  avg_session_gap: number | null;
  days_since_useful_access: number | null;
  days_since_creation: number | null;
  cosine_to_prompt: number;
  tags: string[];
  estimated_tokens: number;
  // Expected intermediate values
  expected_stability: number;
  expected_entry_rs: number;
  expected_blended_rs: number;
  expected_raw_base: number;
  expected_content_gate: number;
  expected_eff_conf: number;
  expected_status_mult: number;
  expected_phase_boost: number;
  expected_base_score: number;
  expected_importance_score: number;
}

export const SCORING_SCENARIO = {
  current_session_index: 25,
  current_phase: "discovery",
  prompt: "prepare for upcoming depositions",
};

export const GOLDEN_DATASET: TestEntry[] = [
  {
    entry_id: "test-entry-001",
    type: "decision",
    title: "Motion strategy: file for summary judgment",
    content: "Decision to file for summary judgment on breach of contract claim. Rationale: strong documentary evidence, defendant's deposition testimony supports key elements.",
    section: "decisions",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "verified",
    confidence: 0.90,
    foundational: false,
    access_utility_sum: 9.2,
    storage_strength: 4.2,
    times_derived: 2,
    created_session_index: 5,
    last_useful_accessed_session_index: 24,
    avg_session_gap: 2.5,
    days_since_useful_access: 1.5,
    days_since_creation: null,
    cosine_to_prompt: 0.32,
    tags: ["strategy", "motion-practice", "summary-judgment"],
    estimated_tokens: 250,
    expected_stability: 24.9157,
    expected_entry_rs: 0.9502,
    expected_blended_rs: 0.9577,
    expected_raw_base: 0.8411,
    expected_content_gate: 0.4110,
    expected_eff_conf: 0.8800,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.0,
    expected_base_score: 0.3042,
    expected_importance_score: 0.8411,
  },
  {
    entry_id: "test-entry-002",
    type: "constraint",
    title: "Discovery deadline: March 15, 2026",
    content: "All discovery must be completed by March 15, 2026 per court scheduling order. No extensions granted.",
    section: "constraints",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "verified",
    confidence: 0.98,
    foundational: true,
    access_utility_sum: 2.1,
    storage_strength: 3.0,
    times_derived: 0,
    created_session_index: 3,
    last_useful_accessed_session_index: 15,
    avg_session_gap: 4.0,
    days_since_useful_access: 14.0,
    days_since_creation: null,
    cosine_to_prompt: 0.61,
    tags: ["discovery", "deadline", "schedule"],
    estimated_tokens: 180,
    expected_stability: 12.9888,
    expected_entry_rs: 0.4353,
    expected_blended_rs: 0.5200,
    expected_raw_base: 0.3805,
    expected_content_gate: 0.9578,
    expected_eff_conf: 0.9560,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.4530,
    expected_importance_score: 0.4947,
  },
  {
    entry_id: "test-entry-003",
    type: "observation",
    title: "Opposing counsel tends to delay depositions",
    content: "Pattern observed: opposing counsel Blake has requested continuances on 3 of 4 scheduled depositions. Likely to attempt delay on upcoming depositions.",
    section: "observations",
    subject_type: "person",
    subject_id: "opposing-counsel-blake",
    epistemic_status: "asserted",
    confidence: 0.78,
    foundational: false,
    access_utility_sum: 3.8,
    storage_strength: 3.6,
    times_derived: 1,
    created_session_index: 8,
    last_useful_accessed_session_index: 23,
    avg_session_gap: 3.0,
    days_since_useful_access: 2.5,
    days_since_creation: null,
    cosine_to_prompt: 0.93,
    tags: ["discovery", "depositions", "opposing-counsel"],
    estimated_tokens: 220,
    expected_stability: 17.3269,
    expected_entry_rs: 0.8718,
    expected_blended_rs: 0.8718,
    expected_raw_base: 0.6177,
    expected_content_gate: 0.9990,
    expected_eff_conf: 0.7660,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.6145,
    expected_importance_score: 0.8030,
  },
  {
    entry_id: "test-entry-004",
    type: "working_model",
    title: "Case theory: breach of contract with fraud overlay",
    content: "Primary case theory is breach of contract with fraudulent concealment overlay. Timeline contradiction is primary impeachment path. Three key witnesses support breach elements.",
    section: "working-model/case-theory",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "hypothesis",
    confidence: 0.86,
    foundational: true,
    access_utility_sum: 16.5,
    storage_strength: 5.0,
    times_derived: 5,
    created_session_index: 2,
    last_useful_accessed_session_index: 24,
    avg_session_gap: 1.5,
    days_since_useful_access: 1.0,
    days_since_creation: null,
    cosine_to_prompt: 0.28,
    tags: ["case-theory", "pleadings", "fraud"],
    estimated_tokens: 300,
    expected_stability: 28.1899,
    expected_entry_rs: 0.9581,
    expected_blended_rs: 0.9644,
    expected_raw_base: 0.9858,
    expected_content_gate: 0.4000,
    expected_eff_conf: 0.8420,
    expected_status_mult: 0.75,
    expected_phase_boost: 1.0,
    expected_base_score: 0.2490,
    expected_importance_score: 0.9858,
  },
  {
    entry_id: "test-entry-005",
    type: "agent_state",
    title: "Associate-Opus excels at cross-section consistency",
    content: "Associate-Opus demonstrates strong cross-section consistency checking. Best for structural review tasks.",
    section: "agent-state",
    subject_type: "agent",
    subject_id: "associate-opus",
    epistemic_status: "verified",
    confidence: 0.84,
    foundational: false,
    access_utility_sum: 1.4,
    storage_strength: 1.8,
    times_derived: 0,
    created_session_index: 10,
    last_useful_accessed_session_index: 18,
    avg_session_gap: 4.0,
    days_since_useful_access: 7.0,
    days_since_creation: null,
    cosine_to_prompt: 0.03,
    tags: ["agent-selection", "review", "consistency"],
    estimated_tokens: 150,
    expected_stability: 10.0507,
    expected_entry_rs: 0.4683,
    expected_blended_rs: 0.4683,
    expected_raw_base: 0.2943,
    expected_content_gate: 0.1000,
    expected_eff_conf: 0.8230,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.0,
    expected_base_score: 0.0242,
    expected_importance_score: 0.2943,
  },
  {
    entry_id: "test-entry-006",
    type: "project_state",
    title: "Phase: discovery, approaching depositions",
    content: "Project is in active discovery phase. Three depositions scheduled for next two weeks. Document production 80% complete.",
    section: "active-context",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "verified",
    confidence: 0.92,
    foundational: false,
    access_utility_sum: 6.5,
    storage_strength: 4.0,
    times_derived: 3,
    created_session_index: 6,
    last_useful_accessed_session_index: 25,
    avg_session_gap: 2.0,
    days_since_useful_access: 0.0,
    days_since_creation: null,
    cosine_to_prompt: 0.88,
    tags: ["discovery", "depositions", "schedule"],
    estimated_tokens: 200,
    expected_stability: 20.8163,
    expected_entry_rs: 1.0000,
    expected_blended_rs: 1.0000,
    expected_raw_base: 0.8125,
    expected_content_gate: 0.9983,
    expected_eff_conf: 0.8990,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.9480,
    expected_importance_score: 1.0563,
  },
  {
    entry_id: "test-entry-007",
    type: "decision",
    title: "Rejected arbitration — prefer jury trial",
    content: "Decision to reject arbitration clause enforcement. Rationale: jury trial more favorable given sympathetic fact pattern.",
    section: "decisions",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "verified",
    confidence: 0.88,
    foundational: false,
    access_utility_sum: 0.8,
    storage_strength: 2.4,
    times_derived: 1,
    created_session_index: 4,
    last_useful_accessed_session_index: 6,
    avg_session_gap: null,
    days_since_useful_access: 28.0,
    days_since_creation: null,
    cosine_to_prompt: 0.06,
    tags: ["forum", "trial-strategy", "jury"],
    estimated_tokens: 200,
    expected_stability: 4.7024,
    expected_entry_rs: 0.0500,
    expected_blended_rs: 0.1925,
    expected_raw_base: 0.2230,
    expected_content_gate: 0.1000,
    expected_eff_conf: 0.8610,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.0,
    expected_base_score: 0.0192,
    expected_importance_score: 0.2230,
  },
  {
    entry_id: "test-entry-008",
    type: "observation",
    title: "New: opposing expert report contains inconsistencies",
    content: "Opposing expert's report contains internal contradictions: methodology section claims regression analysis but results show simple averages. Potential Daubert challenge.",
    section: "observations",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "hypothesis",
    confidence: 0.62,
    foundational: false,
    access_utility_sum: 0.0,
    storage_strength: 1.2,
    times_derived: 0,
    created_session_index: 25,
    last_useful_accessed_session_index: null,
    avg_session_gap: null,
    days_since_useful_access: null,
    days_since_creation: 0.3,
    cosine_to_prompt: 0.81,
    tags: ["discovery", "expert", "depositions"],
    estimated_tokens: 280,
    expected_stability: 3.0000,
    expected_entry_rs: 0.9741,
    expected_blended_rs: 0.9780,
    expected_raw_base: 0.4392,
    expected_content_gate: 0.9960,
    expected_eff_conf: 0.6140,
    expected_status_mult: 0.75,
    expected_phase_boost: 1.3,
    expected_base_score: 0.2619,
    expected_importance_score: 0.5710,
  },
  {
    entry_id: "test-entry-009",
    type: "working_model",
    title: "Damages model: lost profits + consequential",
    content: "Damages model centers on lost profits with consequential damages. Expert economist retained. Preliminary estimate: $2.4M lost profits, $800K consequential.",
    section: "working-model/damages",
    subject_type: "issue",
    subject_id: "damages-model",
    epistemic_status: "hypothesis",
    confidence: 0.83,
    foundational: false,
    access_utility_sum: 12.0,
    storage_strength: 4.8,
    times_derived: 4,
    created_session_index: 3,
    last_useful_accessed_session_index: 22,
    avg_session_gap: 1.5,
    days_since_useful_access: 3.0,
    days_since_creation: null,
    cosine_to_prompt: 0.18,
    tags: ["damages", "economics", "experts"],
    estimated_tokens: 250,
    expected_stability: 25.2623,
    expected_entry_rs: 0.8736,
    expected_blended_rs: 0.8736,
    expected_raw_base: 0.9114,
    expected_content_gate: 0.1151,
    expected_eff_conf: 0.8135,
    expected_status_mult: 0.75,
    expected_phase_boost: 1.0,
    expected_base_score: 0.0640,
    expected_importance_score: 0.9114,
  },
  {
    entry_id: "test-entry-010",
    type: "constraint",
    title: "Budget cap: $50K remaining for expert witnesses",
    content: "Expert witness budget remaining: $50,000. Must cover Dr. Smith retention and potential rebuttal expert. Source: Q1 budget review.",
    section: "constraints",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "verified",
    confidence: 0.95,
    foundational: true,
    access_utility_sum: 0.6,
    storage_strength: 2.2,
    times_derived: 0,
    created_session_index: 7,
    last_useful_accessed_session_index: 8,
    avg_session_gap: null,
    days_since_useful_access: 21.0,
    days_since_creation: null,
    cosine_to_prompt: 0.46,
    tags: ["budget", "experts", "discovery"],
    estimated_tokens: 200,
    expected_stability: 3.7600,
    expected_entry_rs: 0.0500,
    expected_blended_rs: 0.1925,
    expected_raw_base: 0.1800,
    expected_content_gate: 0.7892,
    expected_eff_conf: 0.9275,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.1713,
    expected_importance_score: 0.2340,
  },
  {
    entry_id: "test-entry-011",
    type: "observation",
    title: "Witness list finalized for depositions",
    content: "Deposition witness list finalized: 4 fact witnesses, 2 expert witnesses. Priority order established based on discovery needs.",
    section: "observations",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "asserted",
    confidence: 0.85,
    foundational: false,
    access_utility_sum: 4.2,
    storage_strength: 3.2,
    times_derived: 1,
    created_session_index: 12,
    last_useful_accessed_session_index: 24,
    avg_session_gap: 3.0,
    days_since_useful_access: 1.5,
    days_since_creation: null,
    cosine_to_prompt: 0.91,
    tags: ["discovery", "depositions", "witnesses"],
    estimated_tokens: 200,
    expected_stability: 18.2113,
    expected_entry_rs: 0.9324,
    expected_blended_rs: 0.9425,
    expected_raw_base: 0.6400,
    expected_content_gate: 0.9988,
    expected_eff_conf: 0.8325,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.6918,
    expected_importance_score: 0.8320,
  },
  {
    entry_id: "test-entry-012",
    type: "constraint",
    title: "Judge prefers concise briefs under 20 pages",
    content: "Judge Martinez has expressed preference for briefs under 20 pages. Longer submissions have been returned with admonishment.",
    section: "constraints",
    subject_type: "person",
    subject_id: "judge-martinez",
    epistemic_status: "verified",
    confidence: 0.92,
    foundational: false,
    access_utility_sum: 2.5,
    storage_strength: 2.8,
    times_derived: 0,
    created_session_index: 9,
    last_useful_accessed_session_index: 20,
    avg_session_gap: 5.5,
    days_since_useful_access: 5.0,
    days_since_creation: null,
    cosine_to_prompt: 0.15,
    tags: ["briefing", "judge", "procedure"],
    estimated_tokens: 180,
    expected_stability: 14.7825,
    expected_entry_rs: 0.6874,
    expected_blended_rs: 0.6874,
    expected_raw_base: 0.4495,
    expected_content_gate: 0.1000,
    expected_eff_conf: 0.8990,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.0,
    expected_base_score: 0.0404,
    expected_importance_score: 0.4495,
  },
  {
    entry_id: "test-entry-013",
    type: "todo",
    title: "Privilege log needs updating before production",
    content: "Privilege log requires update before document production deadline. 47 new documents flagged for privilege review since last update.",
    section: "todos",
    subject_type: "matter",
    subject_id: "case-main",
    epistemic_status: "asserted",
    confidence: 0.75,
    foundational: false,
    access_utility_sum: 1.8,
    storage_strength: 1.5,
    times_derived: 0,
    created_session_index: 20,
    last_useful_accessed_session_index: 22,
    avg_session_gap: 1.0,
    days_since_useful_access: 3.0,
    days_since_creation: null,
    cosine_to_prompt: 0.72,
    tags: ["discovery", "privilege", "production"],
    estimated_tokens: 200,
    expected_stability: 9.5608,
    expected_entry_rs: 0.6993,
    expected_blended_rs: 0.7444,
    expected_raw_base: 0.4028,
    expected_content_gate: 0.9883,
    expected_eff_conf: 0.7375,
    expected_status_mult: 1.00,
    expected_phase_boost: 1.3,
    expected_base_score: 0.3817,
    expected_importance_score: 0.5236,
  },
];

// Subject Halo reference data
export const SUBJECT_HALO_DATA = {
  "matter/case-main": {
    entry_count: 9,
    max_rs: 1.0000,
    dampened: true,
    beta: 0.15,
    entry_ids: ["test-entry-001", "test-entry-002", "test-entry-004",
                "test-entry-006", "test-entry-007", "test-entry-008",
                "test-entry-010", "test-entry-011", "test-entry-013"],
  },
  "person/opposing-counsel-blake": {
    entry_count: 1,
    max_rs: 0.8718,
    dampened: false,
    beta: 0.30,
    entry_ids: ["test-entry-003"],
  },
  "agent/associate-opus": {
    entry_count: 1,
    max_rs: 0.4683,
    dampened: false,
    beta: 0.30,
    entry_ids: ["test-entry-005"],
  },
  "issue/damages-model": {
    entry_count: 1,
    max_rs: 0.8736,
    dampened: false,
    beta: 0.30,
    entry_ids: ["test-entry-009"],
  },
  "person/judge-martinez": {
    entry_count: 1,
    max_rs: 0.6874,
    dampened: false,
    beta: 0.30,
    entry_ids: ["test-entry-012"],
  },
};

// Expected injection ranking (base_score DESC)
export const EXPECTED_INJECTION_RANKING = [
  "test-entry-006",  // 0.9480
  "test-entry-011",  // 0.6918
  "test-entry-003",  // 0.6145
  "test-entry-002",  // 0.4530
  "test-entry-013",  // 0.3817
  "test-entry-001",  // 0.3042
  "test-entry-008",  // 0.2619
  "test-entry-004",  // 0.2490
  "test-entry-010",  // 0.1713
  "test-entry-009",  // 0.0640
  "test-entry-012",  // 0.0404
  "test-entry-005",  // 0.0242
  "test-entry-007",  // 0.0192
];
```

### AUDN Test Scenarios (Walkthrough 3)

```typescript
interface AUDNScenario {
  scenario_id: string;
  description: string;
  new_content: string;
  new_content_hash: string;
  existing_entries: { entry_id: string; content_hash: string; cosine_similarity: number }[];
  expected_decision: "REINFORCE" | "MERGE_SUGGESTED" | "CREATE";
  expected_embedding_computed: boolean;
}

export const AUDN_SCENARIOS: AUDNScenario[] = [
  {
    scenario_id: "audn-001",
    description: "Exact hash match → REINFORCE without embedding",
    new_content: "Case theory: breach of contract with fraud overlay",
    new_content_hash: "a1b2c3d4e5f6",
    existing_entries: [
      { entry_id: "EX-1", content_hash: "a1b2c3d4e5f6", cosine_similarity: 1.0 },
    ],
    expected_decision: "REINFORCE",
    expected_embedding_computed: false,
  },
  {
    scenario_id: "audn-002",
    description: "Near-duplicate cosine ≥ 0.92 → REINFORCE via embedding",
    new_content: "Case theory: contract breach with fraudulent concealment overlay",
    new_content_hash: "x7y8z9",
    existing_entries: [
      { entry_id: "EX-1", content_hash: "a1b2c3d4e5f6", cosine_similarity: 0.94 },
      { entry_id: "EX-2", content_hash: "d4e5f6g7h8", cosine_similarity: 0.72 },
    ],
    expected_decision: "REINFORCE",
    expected_embedding_computed: true,
  },
  {
    scenario_id: "audn-003",
    description: "Similar content 0.75-0.92 → MERGE_SUGGESTED",
    new_content: "Case theory update: focus shifted to negligent misrepresentation",
    new_content_hash: "m1n2o3",
    existing_entries: [
      { entry_id: "EX-1", content_hash: "a1b2c3d4e5f6", cosine_similarity: 0.80 },
      { entry_id: "EX-2", content_hash: "d4e5f6g7h8", cosine_similarity: 0.65 },
    ],
    expected_decision: "MERGE_SUGGESTED",
    expected_embedding_computed: true,
  },
  {
    scenario_id: "audn-004",
    description: "Completely new content cosine < 0.75 → CREATE",
    new_content: "Punitive damages available under fraud claim if malice proven",
    new_content_hash: "p4q5r6",
    existing_entries: [
      { entry_id: "EX-1", content_hash: "a1b2c3d4e5f6", cosine_similarity: 0.30 },
      { entry_id: "EX-2", content_hash: "d4e5f6g7h8", cosine_similarity: 0.25 },
    ],
    expected_decision: "CREATE",
    expected_embedding_computed: true,
  },
  {
    scenario_id: "audn-005",
    description: "Merge eligible — 3 entries with all pairwise cosines ≥ 0.70",
    new_content: "N/A — this tests sams_merge eligibility, not sams_write",
    new_content_hash: "N/A",
    existing_entries: [
      { entry_id: "F-1", content_hash: "f1hash", cosine_similarity: 0.82 }, // F1↔F2
      { entry_id: "F-2", content_hash: "f2hash", cosine_similarity: 0.75 }, // F2↔F3
      { entry_id: "F-3", content_hash: "f3hash", cosine_similarity: 0.71 }, // F1↔F3
    ],
    expected_decision: "CREATE", // merge check, not AUDN — included for completeness
    expected_embedding_computed: true,
  },
];
```

### Accessibility Dynamics Test Data (Walkthrough 5)

```typescript
interface AccessibilitySession {
  session_index: number;
  event: "written" | "accessed" | "not_accessed" | "score_only";
  useful_score: number | null;
  expected_storage_strength: number;
  expected_access_utility_sum: number;
  expected_avg_session_gap: number | null;
  expected_stability: number;
  expected_rs: number;
  expected_confidence: number;
}

export const ACCESSIBILITY_TRACE: AccessibilitySession[] = [
  {
    session_index: 1,
    event: "written",
    useful_score: null,
    expected_storage_strength: 0.50,
    expected_access_utility_sum: 0.0,
    expected_avg_session_gap: null,
    expected_stability: 3.0000,
    expected_rs: 1.0000,
    expected_confidence: 0.800,
  },
  {
    session_index: 2,
    event: "not_accessed",
    useful_score: null,
    expected_storage_strength: 0.50,
    expected_access_utility_sum: 0.0,
    expected_avg_session_gap: null,
    expected_stability: 3.0000,
    expected_rs: 0.6685,
    expected_confidence: 0.800,
  },
  {
    session_index: 3,
    event: "accessed",
    useful_score: 0.8,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 0.8,
    expected_avg_session_gap: null,
    expected_stability: 4.7024,
    expected_rs: 1.0000,
    expected_confidence: 0.804,
  },
  {
    session_index: 4,
    event: "not_accessed",
    useful_score: null,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 0.8,
    expected_avg_session_gap: null,
    expected_stability: 4.7024,
    expected_rs: 0.7735,
    expected_confidence: 0.804,
  },
  {
    session_index: 5,
    event: "accessed",
    useful_score: 0.3,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 1.1,
    expected_avg_session_gap: 2.0,
    expected_stability: 7.6645,
    expected_rs: 1.0000,
    expected_confidence: 0.808,
  },
  {
    session_index: 6,
    event: "not_accessed",
    useful_score: null,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 1.1,
    expected_avg_session_gap: 2.0,
    expected_stability: 7.6645,
    expected_rs: 0.8542,
    expected_confidence: 0.808,
  },
  {
    session_index: 7,
    event: "not_accessed",
    useful_score: null,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 1.1,
    expected_avg_session_gap: 2.0,
    expected_stability: 7.6645,
    expected_rs: 0.7381,
    expected_confidence: 0.808,
  },
  {
    session_index: 8,
    event: "not_accessed",
    useful_score: null,
    expected_storage_strength: 0.60,
    expected_access_utility_sum: 1.1,
    expected_avg_session_gap: 2.0,
    expected_stability: 7.6645,
    expected_rs: 0.6406,
    expected_confidence: 0.808,
  },
  {
    session_index: 9,
    event: "accessed",
    useful_score: 0.9,
    expected_storage_strength: 0.70,
    expected_access_utility_sum: 2.0,
    expected_avg_session_gap: 3.0,
    expected_stability: 12.1355,
    expected_rs: 1.0000,
    expected_confidence: 0.812,
  },
  {
    session_index: 10,
    event: "score_only",
    useful_score: null,
    expected_storage_strength: 0.70,
    expected_access_utility_sum: 2.0,
    expected_avg_session_gap: 3.0,
    expected_stability: 12.1355,
    expected_rs: 0.9052,
    expected_confidence: 0.812,
  },
];
```

---

*End of numerical walkthrough fixtures.*
