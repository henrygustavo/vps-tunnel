# SPEC 01 — Environment-aware SSH tunnel CLI

> **Status:** Implemented
> **Depends on:** None
> **Date:** 2026-12-21
> **Objective:** Manage the VPS db/cache SSH tunnels per environment from a JSON config via background open/close commands, presented through a rich colored console UI with latency probes, spinners and a watch mode.

## Scope

**In:**

- `tunnels.json` at the repo root as the single source of truth for environments, host, services and ports, with an optional `label` for display. TypeScript types in `src/config.ts` validate the file at load.
- Three commands: `status` (live table with end-to-end probes, plus `--watch` and `--json`), `open [env]`, `close [env]` — env defaults to `dev` — and a rich `help` as the no-args default. `--quiet` applies to all commands.
- Background lifecycle: one detached `ssh -N` per environment carrying both `-L` forwards, tracked via a PID file at `~/.local/state/vps-tunnel/<env>.pid`.
- Idempotent `open`/`close` (message + exit 0), fail-fast exit 1 when a foreign process holds a local port, automatic cleanup of stale PID files.
- Console UI: spinner while waiting, Unicode box tables with `●`/`✓`/`✗` glyphs, one fixed semantic palette, per-service latency in ms, uptime and last-checked timestamps, actionable errors that name the offending PID and print the fix command.
- Colored output via `picocolors`, auto-disabled when stdout is not a TTY.
- Global `tunnel` command via `package.json` `bin` + `bun link`, usable from any directory.
- `README.md` rewritten with the CLI usage.

**Out of scope (for future specs):**

- Web UI or interactive TUI. The user chose plain CLI tables; a richer UI is its own spec if it ever lands.
- A separate instant `list` command — folded into `status` by user amendment. Closed envs still render instantly; probes only run for open envs.
- `--json` on commands other than `status`.
- Auto-reconnect when the ssh connection drops mid-session.
- Per-service granularity (`open dev/db`). Open/close works per environment only.
- Services other than `db` and `cache`; hosts other than `root@148.230.72.122`.
- Config outside the repo (`~/.config`, `VPS_TUNNEL_CONFIG` overrides).
- Windows support.
- Any change to the Dokploy containers or `siopin-web-api-v2`.

## Data model

```json
// tunnels.json (repo root)
{
  "dev": {
    "host": "root@148.230.72.122",
    "label": "hostinger-vps",
    "services": [
      { "name": "db", "localPort": 5432, "remotePort": 15432 },
      { "name": "cache", "localPort": 6379, "remotePort": 16379 }
    ]
  },
  "prod": {
    "host": "root@148.230.72.122",
    "label": "hostinger-vps",
    "services": [
      { "name": "db", "localPort": 5432, "remotePort": 25432 },
      { "name": "cache", "localPort": 6379, "remotePort": 26379 }
    ]
  }
}
```

```ts
// src/config.ts — types only; the JSON above is the source of truth
interface TunnelService { name: string; localPort: number; remotePort: number; }
interface TunnelEnv { host: string; label?: string; services: TunnelService[]; }
type TunnelsConfig = Record<string, TunnelEnv>;
```

```json
// status --json output shape
{
  "checkedAt": "2026-12-21T14:32:07.000Z",
  "envs": [
    {
      "env": "dev",
      "state": "open",
      "uptimeSeconds": 8002,
      "services": [
        { "name": "db", "localPort": 5432, "state": "up", "latencyMs": 18 },
        { "name": "cache", "localPort": 6379, "state": "up", "latencyMs": 12 }
      ]
    }
  ]
}
```

Conventions:

- `localPort` is what your app connects to; `remotePort` is the port published on the VPS.
- Both envs map the standard local ports (5432, 6379) to their VPS ports — dev to 15432/16379, prod to 25432/26379.
- Dev and prod share the same local ports, so only one env can be open at a time; switching envs is `close` then `open`.
- PID file path: `~/.local/state/vps-tunnel/<env>.pid`, contents = ssh PID. The file's mtime is the tunnel start time (source of uptime).
- CLI surface: `tunnel [status|open|close|help] [env] [--watch] [--json] [--quiet]`.
- `--watch` and `--json` apply to `status` only. `--watch` requires a TTY.
- Success line: `<env> up: db <port>, cache <port>`.
- Probe contract: send a minimal handshake (redis `PING`, Postgres SSLRequest) to `127.0.0.1:<localPort>`; any reply within 2 s = UP with its RTT, refusal/timeout = DOWN.
- Palette (fixed, all commands): green = open/up, red = down, yellow = latency 50–149 ms, cyan = headers, dim = closed/secondary. Latency coloring: green < 50 ms, yellow 50–149 ms, red ≥ 150 ms.
- Glyphs: `●` open, `○` closed, `✓` up, `✗` down.
- `--watch` repaint interval: 2 s.

Reference rendering of `status` (dev open, prod closed):

```
╭─ dev ──────────────────── ● open · 2h 13m ─╮
│ db     5432 → 15432         18ms    ✓ up   │
│ cache  6379 → 16379         12ms    ✓ up   │
╰────────────────────────────────────────────╯
╭─ prod ─────────────────── ○ closed ────────╮
│ db     5432 → 25432          —     closed  │
│ cache  6379 → 26379          —     closed  │
╰────────────────────────────────────────────╯
last checked 14:32:07 · 1 tunnel open · hostinger-vps (148.230.72.122)
```

## Implementation plan

1. Create `tunnels.json` with the structure above. Rewrite `src/config.ts` as a loader: resolve the file relative to the CLI's own install location (not the cwd), validate its shape, and exit 1 with a message naming the file when it is missing or malformed. Add `src/index.ts` dispatch with `help` as the no-args default (usage, real examples, env list read from `tunnels.json`). Manual test: a corrupted JSON exits 1 naming the file; `bun src/index.ts` shows help with both envs.
2. Add the `picocolors` dependency and create `src/ui.ts`: the fixed palette, Unicode box-table renderer with `●`/`✓`/`✗` glyphs, and column padding. Wire `help` through it (the box renderer is consumed by `status` in step 6). Manual test: `bun src/index.ts` renders colored help; `bun src/index.ts | cat` contains no ANSI codes.
3. Implement `open [env]`: resolve the env (default `dev`), spawn a detached `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L <local>:127.0.0.1:<remote>` per service with the env's host, write the PID file, then show a hand-rolled spinner while polling the local ports (≤10 s) before printing `<env> up: db <port>, cache <port>`. On failure, kill the child and exit 1 with an actionable message naming the holding PID (including its process name) and the `lsof -ti :<port> | xargs kill` fix. Manual test: `bun src/index.ts open` shows the spinner, then `nc -z 127.0.0.1 5432` succeeds; with a foreign listener on 5432 the error names its PID, its process and the fix command; closing the terminal leaves the tunnel up.
4. Implement `close [env]`: read the PID file, verify the process command line still matches `ssh -N`, send SIGTERM, wait for the local ports to release, remove the PID file. Manual test: `bun src/index.ts close` → `nc -z 127.0.0.1 5432` fails and the PID file is gone.
5. Harden `open`/`close`: an alive PID on `open` prints `dev already open (pid …)` and exits 0; a stale PID file is removed and `open` proceeds; `close` on a closed env prints a message and exits 0. Manual test: run `open` twice → second run exits 0 with the message; fake a stale PID file → `open` recovers.
6. Create `src/probe.ts` (redis `PING`, Postgres SSLRequest, 2 s timeout, returns RTT) and the `status` command: PID state per env, probes for open envs, rendered through `src/ui.ts` as the card-per-env box table from the reference rendering — state + uptime in the header, latency per service, footer with last-checked time, open count and `label`. Manual test: with dev open, `status` shows `● open · …m`, both services `✓ up` with ms values; after `close`, `○ closed`; calling the probe against a closed port returns DOWN.
7. Add the output flags: `status --watch` (repaint every 2 s via a single ANSI clear+redraw write, exits 1 with a clear message on a non-TTY), `status --json` (the shape above), and `--quiet` on `open`/`close`/`status` (no success/spinner output, errors still shown). Manual test: `status --watch` live-updates and Ctrl+C exits cleanly; `status --json | jq .` parses; `open --quiet` prints nothing on success.
8. Wire the global command: `package.json` gets `"bin": { "tunnel": "./src/index.ts" }` and `src/index.ts` gets a `#!/usr/bin/env bun` shebang; run `bun link`. Manual test: from `~/projects/siopin/siopin-web-api-v2`, `tunnel open`, `tunnel status`, `tunnel close` all work.
9. Rewrite `README.md`: the three commands with their flags, the `tunnels.json` schema (including `label`), the `bun link` setup, the palette/glyph legend, and troubleshooting (stale port, stale PID, first-time `known_hosts`).

## Acceptance criteria

- [x] `tunnel status` prints both envs with every service's local/remote port, read from `tunnels.json` (works with no tunnels open).
- [x] In a terminal the output uses the fixed palette (green open/up, red down, yellow 50–149 ms latency, cyan headers, dim closed); piped output contains no ANSI escape codes.
- [x] `tunnel open` (no env) opens dev: `nc -z 127.0.0.1 5432` and `nc -z 127.0.0.1 6379` succeed.
- [x] `tunnel open prod` opens prod's configured local ports (5432 and 6379, forwarded to VPS 25432/26379 — status probes UP) while no dev tunnel exists.
- [x] `open` shows an animated spinner while waiting and prints `dev up: db 5432, cache 6379` only after the local ports accept connections.
- [x] After `open`, closing the terminal does not kill the tunnels — a new shell's `status` still reports them open.
- [x] `tunnel status` renders box-drawing borders with `●`/`✓`/`✗` glyphs, a last-checked timestamp, per-service RTT in ms, and uptime for open envs.
- [x] With dev open, `status` reports `db ✓ up` and `cache ✓ up` with latency values; the probe helper reports DOWN against a port with no listener.
- [x] If the ssh process is killed behind the CLI's back, the next `status` reports the env closed and removes the stale PID file.
- [x] `tunnel close` stops both tunnels: both ports stop accepting connections and the PID file is removed.
- [x] `open` on an already-open env prints `already open (pid …)` and exits 0; `close` on a closed env prints a message and exits 0.
- [x] With a foreign process holding port 5432, `open dev` exits 1, the error names the holding PID and its process (e.g. `(nc)`), prints `lsof -ti :5432 | xargs kill`, and no PID file or ssh child is left behind.
- [x] Missing or malformed `tunnels.json` exits 1 with a message naming the file; an unknown env exits 1 listing the valid envs.
- [x] The no-args help shows colored usage, at least one real example, and the envs read from `tunnels.json`.
- [x] `status --watch` repaints about every 2 s until Ctrl+C; on a non-TTY it exits 1 with a clear message.
- [x] `status --json` output parses with `jq` and includes env, state, service states and `latencyMs`.
- [x] `--quiet` on `open`/`close`/`status` prints nothing on success; errors are still shown.
- [x] After `bun link`, all commands work from `siopin-web-api-v2`.
- [x] `README.md` documents the commands, the flags, the `tunnels.json` schema, the `bun link` setup and the troubleshooting steps.

## Decisions

- **Yes:** all eight console-UI enhancements adopted (spinner, box tables + glyphs + palette, latency, actionable errors, uptime/timestamps, rich help, `--json`/`--quiet`, `--watch`) — the user selected every offered idea.
- **Yes:** card-per-env box rendering (see reference). The env header carries state + uptime; the footer carries last-checked, open count and `label`.
- **Yes:** `tunnels.json` at the repo root as source of truth. Reverses the first round's typed-config choice — editing ports must not require touching code. TS types only validate at load.
- **No:** typed config in `src/config.ts`. Moved to discarded: the JSON file won.
- **Yes:** background `open`/`close` with a PID file per env. Reverses the first round's foreground choice — a status command and idempotent reruns require the tunnel to outlive the command.
- **No:** foreground mode with Ctrl+C as the only close. Moved to discarded.
- **Yes:** separate `list` (instant, static) and `status` (live, probes). A config check should not wait on probe timeouts.
- **No:** separate `list` command — reversed by user amendment during implementation. `status` shows the same ports; closed envs render instantly and probes only run for open envs.
- **Yes:** command renamed `vps-tunnel` → `tunnel` (user amendment) — shorter for daily typing. The PID state dir keeps the `vps-tunnel` name (outside the agreed rename scope) and the repo folder is unchanged.
- **Yes:** end-to-end probes in `status` (redis `PING`, Postgres SSLRequest) measuring RTT. A bare port check passes while the container behind the tunnel is dead.
- **Yes:** latency thresholds green < 50 ms, yellow 50–149 ms, red ≥ 150 ms — meaningful because traffic crosses Hostinger's public internet.
- **Yes:** PID file per env at `~/.local/state/vps-tunnel/<env>.pid`; mtime doubles as start time; command line verified before killing. No second state file, immune to PID reuse.
- **Yes:** idempotent `open` and `close` (message + exit 0). Reruns must not look like failures; foreign port conflicts still fail fast with exit 1.
- **Yes:** actionable errors name the holding PID and print the copy-paste fix command.
- **Yes:** port-held errors also name the holder's process (user amendment after the message pointed at a live local Postgres without revealing what it was).
- **Yes:** env as a positional argument defaulting to `dev`. Carries the first round's default-dev choice to the new command shape.
- **Yes:** `picocolors` for console color; the spinner is hand-rolled in `src/ui.ts` (~15 lines) so `picocolors` stays the only new dependency.
- **Yes:** one detached ssh per env carrying both `-L` flags, with `ExitOnForwardFailure=yes` and `ServerAliveInterval=30`.
- **Yes:** global install via `package.json` `bin` + `bun link`. Tunnels are opened from `siopin-web-api-v2`, not from this repo.
- **No:** CLI parsing library (citty, commander). A handful of subcommands stays ~30 lines hand-rolled.
- **No:** table formatting library. Box rendering plus `picocolors` is enough.
- **No:** web UI or interactive TUI. Explicitly chosen as plain CLI tables; `--watch` is a plain repaint, not a TUI. A richer UI is a separate spec if it ever lands.
- **No:** per-service granularity (`open dev/db`). Per-env chosen; can come later if ever needed.
- **No:** config outside the repo or `VPS_TUNNEL_CONFIG` overrides. One versioned file, resolved via the CLI's install location so the global command finds it from any cwd.
- **No:** `--json` beyond `status`. Scripts consume live state, not static config; can be added later if needed.
- **Yes:** `@types/bun` (dev) + `tsconfig.json` for typechecking — user-approved during implementation. Dev-only; picocolors remains the only runtime dependency.

## Risks

| Risk                                                            | Mitigation                                                                                                        |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| ssh dies silently while backgrounded.                           | `status` detects the dead PID, reports the env closed and removes the stale file. Auto-reconnect is out of scope.  |
| Stale PID file points at a recycled PID.                        | Before killing, `close`/`status` verify the command line still matches `ssh -N`.                                   |
| A foreign process holds a local port.                           | `ExitOnForwardFailure=yes`: ssh exits, the CLI names the PID with its process name and prints the fix command, then exits 1. |
| Detached ssh dies when the terminal closes.                     | Spawn detached from the session; covered by an acceptance test.                                                    |
| `--watch` repaint flickers.                                     | One ANSI clear+repaint write per 2 s cycle; no partial line updates.                                               |
| A new machine lacks `known_hosts` entry or a ssh key.           | README: run `ssh root@148.230.72.122` once manually first. Same requirement as today's manual flow.                |

## What is **not** in this spec

- Web UI or interactive TUI (a separate spec if it ever lands).
- A separate `list` command (folded into `status` during implementation).
- `--json` on commands other than `status`.
- Auto-reconnect on connection loss.
- Per-service open/close (`open dev/db`).
- Services other than `db` and `cache`, hosts other than `root@148.230.72.122`.
- Config outside the repo.
- Windows support.

Each one of those, if it lands, goes in its own spec.
