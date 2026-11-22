<!--
Lead with what the change does and why. Each heading is an element of the ACF policy (CONTRIBUTING.md in the hub) or of SAMS's CONTRIBUTING.md; leave out one that doesn't apply and say why where it isn't obvious.
Straight to a PR: a typo or documentation fix, or a localized bug fix that comes with a test failing without it, corrects a defect (a crash, a hang, an error where none should occur, or a result the documentation or tests contradict), and changes no interface, default, permission, dependency, stored data, way existing stored data is read, or model-visible text. In SAMS, a fix that changes search results or what the session start contains always starts with an issue, as does any change to what a design-first area listed in CONTRIBUTING.md is meant to do. For issue-first work, open the PR once the issue is labelled `wanted`, or `design agreed` where a design was asked for.
-->

### What and why

Related issue: #

### Changes

### Verification

<!-- Each command and its result: `bun run typecheck`, and `bun run test -- <files>` for the areas you touched. Where it ran: OS and version, `bun --version` (this release declares Bun 1.4.4), and the acf-opencode release or commit if you ran SAMS in it. Tests that skipped with an [SAMS internal-only] line, failures, and anything you couldn't run (platforms, hardware). -->

### The fix's test

<!-- Bug fixes: how you saw the new test fail without the fix (command and output). -->

### What must still hold

<!-- The behaviour your change could affect, each with its check, or "unknown"; CONTRIBUTING.md's "Evidence SAMS needs beyond the shared policy" says what each kind of change also includes. For stored data: unique rows and fields unchanged except where intended. For model-visible text: the pinned-text tests you updated, and each old and new line. "None touched" if so. -->

### Cost when nothing fails

<!-- Only if it runs in every session or turn (the session start, a hook, a tool result, the shared service's main thread): tokens, latency, memory or disk, measured or estimated. -->

### Provenance

### How it was made

### Confirmation

- [ ] I have the right to contribute this under the MIT licence, and I stand behind it, including any part an agent wrote.
