# AGENTS.md

pi-ahp serves Pi coding agent sessions over the Agent Host Protocol (AHP).

## A thin bridge

pi-ahp connects Pi and AHP and adds nothing of its own. Pi's behaviour stays
Pi's, and the protocol side follows AHP. Anything a Pi extension could do
belongs in a separate extension, and Pi's own UI, such as extension dialogs,
is not forwarded.

- Pi runs in-process through its SDK. This keeps the integration
  type-checked and avoids managing Pi processes across platforms.
- Pi's session files are the only source of truth. pi-ahp writes nothing
  into them and keeps no copy of their content; its own per-session state is
  limited to what AHP needs.

## Design

- Reflect Pi's semantics as they are. Where Pi and AHP differ in shape,
  show Pi's plainly rather than translating it elaborately, and use AHP's
  standard meaning wherever one exists.
- Shape code for what it needs now, not for the smallest diff. When a new
  need breaks an assumption, or parameters keep piling up, rethink the design.
- Fix the cause of a bug, so the same kind cannot happen again.
- Keep workarounds for client bugs apart from the main logic, so they are
  easy to remove.

## Code and text

- Prefer straightforward code to clever code. Comments explain why.
- Use one word per concept, consistently across related names. Parameters
  state what the caller means; avoid flags that switch behaviour.
- Do not handle cases that cannot happen.
- Keep user-facing text short and free of details users do not need. The
  README describes what the host supports in AHP terms; runtime behaviour
  belongs in `--help`.

## Tests

- Assert exactly what pi-ahp produces. For what Pi or other libraries
  return, assert only the fields that matter, so additive changes upstream
  do not break tests.
- Test behaviour that depends on Pi with Pi's real components, not
  imitations.
- Keep a test only if it would catch a regression.

## Commits

Commits follow Conventional Commits. `feat:` adds a user-visible
capability; `fix:` covers fixes, improvements and dependency updates.
