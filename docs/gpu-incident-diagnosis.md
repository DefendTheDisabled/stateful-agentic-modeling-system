# GPU embedding incident diagnosis (read-only)

Author: Associate-GPT 2026-10-24T23:13-05:00
Edited by: Associate-GPT ses_e5d2a9cf3ffe6GVpiWeOBPLpe4 2026-11-03T15:50:16-06:00 — CP-stm-121 audit: admission-aware selection and target-metadata refusal.

SAMS keeps retrying GPU embedding while eligible work waits. Text remains saved and pending; search works by words meanwhile. Four failed service generations in one incident mean **needs attention**, not that SAMS has stopped retrying. This procedure investigates a cause; it authorizes no broker termination, configuration change, driver operation, reboot or re-embedding.

## Lead agent: report once per incident

1. Read `sams_status.embedding_service`. Record the incident's start time, failure times/causes, mode, realm log path and retained-log covered interval. Search SAMS for an observation naming that incident start. If already reported, report only a changed cause or material new evidence. Other agents continue their work and disclose words-only search in their reports.
2. Read `gpu-incidents.jsonl` and `.1` in **each** runtime realm on the computer, including a separate v2 instance under `oc-home` when present. Use the paths supplied by each realm, not a guessed production root. Missing/rotated history means **not retained**, never zero failures. Each line describes a worker failure, so several lines may belong to one failed service generation. `servedStable` requires 15 minutes since READY **and at least one successful request**; idle time alone is not service evidence.
3. On Windows, inspect events within **two minutes before and after** each recorded `at`. Use absolute times with their actual offset; do not assume the machine's seasonal offset. A bounded read-only example, replacing the sample times with the recorded values:

   ```powershell
   $at = [DateTimeOffset]::Parse('<incident time with offset>')
   Get-WinEvent -FilterHashtable @{ LogName='System'; StartTime=$at.LocalDateTime.AddMinutes(-2); EndTime=$at.LocalDateTime.AddMinutes(2) }
   Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$at.LocalDateTime.AddMinutes(-2); EndTime=$at.LocalDateTime.AddMinutes(2) }
   ```

   Look for Display event **4101** (display driver stopped responding/recovered), the GPU vendor's driver provider, Kernel-Power **42/107** (sleep/resume), and Application/Windows Error Reporting **LiveKernelEvent 141/117**. Event payload can contain user paths or other sensitive data: do not paste raw events into persistent SAMS entries or embedding logs. Summarize the relevant event class, time and relationship only.
4. Compare the classes and phases: out-of-memory while loading/serving suggests GPU pressure; driver timeout or custody-deadline with large work suggests a long dispatch; a failure after resume suggests a sleep transition; a crash while **retiring** can be the known orderly-exit fp16 panic rather than a failure of serving. These are hypotheses to test, not causes established by the label alone. A log with cause `none` means the classifier found no known pattern, not that the GPU was healthy. Cause `port_unavailable` (an embedding realm other than nomic, CP-stm-108) means no free loopback port in five tries: not a GPU fault; look for software holding or blocking local ports. The classifier does not retain the native error text.
5. Tell Sean the likely cause once, its evidence and uncertainty, and what action (if any) requires him. Have state-manager record the incident observation. A recurring cause becomes its own CP with evidence, owned by the SAMS-front Principal. Repeat the retained-history review at the consolidated build's day-14/28/42 reviews.

## Boundaries

- Do not kill broker processes or change SAMS configuration. A reboot or driver change is Sean's/operator's decision.
- CPU-only is **not** a remedy for a failing GPU. Existing GPU-space entry/file/session vectors stay words-only on a CPU-only installation until an authorized re-spacing mechanism exists.
- Linux GPU mode serves the 8B through llama/CUDA only after its binding is admitted; nomic has no Linux GPU build. A genuinely CPU-only computer can explicitly choose CPU in global configuration; that is installation setup, not failure fallback. macOS broker support remains unavailable; explicit in-process GPU rollback tries WebGPU only.
- Deployment is one selector switch followed immediately by reboot, before opening any window. Old windows kept across the switch are outside this build's guarantee. After using a rollback build, run the currency audit for affected projects on roll-forward under the owning maintenance procedure.

## Linux: read-only diagnosis and setup refusals

- Correlate the recorded incident times with the kernel journal and NVIDIA driver events, not the Windows System log. For each recorded time, inspect a bounded two-minute interval on either side using `journalctl -k --since '<start with offset>' --until '<end with offset>'`; journal access can require the operator. In WSL the Linux journal may not expose the host driver event: correlate with the Windows host logs only when the operator supplies them. Absence of a visible event is not proof of driver health. Keep raw logs out of persistent state; record only relevant event classes, times and uncertainty.
- A `system_config` setup refusal means `/etc/llama.cpp/config.ini` exists or its absence cannot be checked. Ask the user to rename it or explicitly choose processor mode, then reopen. SAMS never edits system files. A `runtime_library` refusal names these requirements: glibc 2.38+, GCC 13 C++ runtime (`GLIBCXX_3.4.32`)+, libgomp1 or equivalent, OpenSSL 3, NVIDIA R580+ for CUDA 13.
- A `device` refusal can reflect missing NVIDIA device nodes. If `/dev/nvidia-uvm` is missing, the operator can run `sudo nvidia-modprobe -u -c=0` or enable the NVIDIA persistence service, then reopen. These are setup actions for the user to authorize, not commands an agent should run as incident diagnosis. WSL uses `/dev/dxg` and does not qualify native device-node setup.
- An `artifact` refusal also covers a runtime target whose ordinary-executable metadata cannot be inspected, including an unreadable capability xattr. It is not evidence of a device fault; SAMS keeps the target refused rather than relaxing the check.
- With no explicit computer mode, the Linux default uses the last successful CUDA0 total-memory measurement **and this build's binding admission**. A capable record cannot select an unadmitted Linux 8B binding: processor mode remains available until an update admits it. Explicit GPU users can set embedding mode to processor to use meaning search meanwhile. This is an admission/setup boundary, not an outage fallback.
- The detection record lives under the broker's persistent state root, bound to `/etc/machine-id`, not a disposable model cache. Measurement still records capability while the binding is unadmitted. Failed, timed-out and device-less checks cannot erase a successful record or change a running mode. An unreadable record keeps GPU mode only when the binding is admitted; otherwise it selects processor mode with `gpu_unadmitted`, without inventing a memory total. The other exits are an explicit computer mode, or deleting the record to **reset automatic selection**. A successful new total changes only the next plugin/process start, never a running provider or a new chat within it.
- Linux GPU mode never reads a retained nomic GPU family as a fallback. Pinned-nomic projects and mixed-home calls choosing nomic can therefore search by words while the 8B is healthy. Do not switch, roll back or pin a model to conceal a service fault.
