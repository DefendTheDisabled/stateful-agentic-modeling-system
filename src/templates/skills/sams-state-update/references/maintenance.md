# Maintenance upkeep
Author: Partner-Opus 2026-11-01T20:09-06:00 - CP-stm-119 T2: maintenance upkeep method.
Edited by: Partner-Opus 2026-11-14T19:18-06:00 — CP-stm-129/130/131 first landing (session 5 overlay); earlier history is in Git.

Load this when you work items from a Maintenance notice, upkeep you noticed, or upkeep a director asked for. The rules are the ones you already hold — Session-start model curation, Write Patterns, Cascade review, Reminder resolution and retirement, and Summaries. Upkeep gives you no leave to change a limit's terms; to shorten, merge, unpin or archive sound state so the start fits; to edit another project's entries; or to use `sams_sql` maintenance mode except for recovery.

## Choosing what to do

Keep upkeep proportionate to the request you are serving (your instructions' Maintenance section); doing none is often right. If project status says upkeep is on hold, do none — listed or noticed — until the line is gone. The notice's order varies between sessions so that sessions working at once tend to start on different items; take them in that order unless you see a reason otherwise. Read each entry's current state before acting: another session may have handled it, and absence from the notice is not evidence either way. If `curation.maintenance` is missing from `sams_status`, it is unknown, not empty.

## Handling each kind

- **Open to-dos and trackers.** Establish from the evidence whether each obligation is done, withdrawn, waiting or open; a tracker holding several is resolved only when all are.
  - Done or withdrawn: resolve or retire it (Reminder resolution and retirement).
  - Waiting on an accurate, still-operative condition: "Last checked <date>: <evidence>; waiting on <condition>".
  - Open, and state shows it is still wanted — an intentional backlog item, ongoing work, a decision that keeps it: "Last reviewed <date>: kept as backlog — <basis>". Do not ask about it merely because it is old.
  - Open, and keeping, scheduling or withdrawing it needs facts, direction or authority you lack: raise it (below) with your recommendation, and write "Raised with <director session or report> <date>: <question>".
  - If you cannot settle it, write nothing on it and say so in your report. A check that failed is not a verification; never report it as one.
  Keep one current handling line per item, with the evidence it still needs, and replace it — wording included — when the situation changes. Use `content_edits` for it. The line moves the item off the notice; after 30 more unchanged days it can be listed again. Before raising a question again, read the item and its citers for an answer, deferral or decision recorded since, and respect what you find.
- **Limits without a reach tag or triggers** (item 3). Add the reach tag and, for a scoped limit, triggers merged with any it has. Never change a limit's terms. Other upkeep item 3 permits — stable citations — you may do; its form rule waits for the occasions it names. Raise only what item 3 does not let you settle.
- **Upkeep you noticed.** Apply the item that governs it: the status directory (item 2: move detail a directory line does not need into the cited entry and check it arrived; drop a front its entry shows closed whose completion no longer affects others' work), a working model (item 4), a profile (item 5, which says when to synthesize and when to report), or an oversized entry (Pre-Decomposition Triage, which may conclude it should stay whole). Where a fix needs facts or authority you lack, raise it instead. When a director declines or defers work you proposed, or asks for an account to stay in an entry, keep the answer as one handling line on the entry ("Proposed <date>: <work>; declined | deferred until <condition> | kept at the director's request, <director session>"), replaced when the answer changes.

## Writing safely

Pass `version` from your read immediately before on every `sams_update` and `sams_supersede`. On a first version conflict, read again and decide again; on a second, leave the entry and report it. Do not merge entries as upkeep: report merge candidates. Make one write per entry where you can. Prefer `content_edits` for narrow upkeep; rewrite a whole entry only when the upkeep needs it, since broad rewrites are where facts get lost. Cascade review and item 7's same-request restorations are part of each change.

## Raising and reporting

Raise questions with your director once, together, in your report: what needs deciding, about which entries, and your recommendation. Keep the upkeep part of your report short. Give one line for each change that altered what an entry claims: the entry, and what you altered, removed or moved and where; item 7's method finds these. Give one line of counts and IDs for mechanical upkeep (tags, triggers, handling lines, resolved to-dos), and say what you left. Write no separate record of upkeep: each entry's change history holds its versions, and your session shows every write.

To reverse a change your director judges wrong, reverse that change against the entry's current text through ordinary evolution, keeping later warranted changes; the entry's change history holds the earlier text.
