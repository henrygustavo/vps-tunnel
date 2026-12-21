---
description: Verifies the acceptance criteria of a spec — marks checkboxes, fixes code issues, and reports results.
agent: spec-verifier
---

Verify the acceptance criteria of the spec `$ARGUMENTS`.

Find the spec file in `specs/` (the user may have written the number like `01`, the slug like `tunnel-lifecycle`, or the full name `01-tunnel-lifecycle`). Read it, locate the acceptance criteria section, verify each criterion against the Bun console app, fix any code issues you find, mark the checkboxes in the spec file, and report a summary at the end.

Verification uses `bun test`, `bunx tsc --noEmit`, and running the CLI (`bun run src/index.ts ...`). Use `--dry-run` and temp directories so no real SSH connections are opened and the repository's own `tunnels.json` / `.vps-tunnel/` state is never touched.
