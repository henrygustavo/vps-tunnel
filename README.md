# tunnel

CLI that opens, closes and health-checks the SSH tunnels to the VPS, so local
apps can reach the Dokploy-managed `db` and `cache` containers. Environments,
ports and host live in `tunnels.json`; the console UI is colored and
script-friendly.

## How it works

For each environment the CLI spawns **one detached `ssh -N`** carrying both
`-L` local forwards, records its PID in `~/.local/state/vps-tunnel/<env>.pid`,
and reports success only once every local port is listening. `status` proves
the services actually answer *through* the tunnel (redis `PING`, Postgres
`SSLRequest`) and shows the round-trip time.

## Setup

```bash
bun install   # picocolors + @types/bun
bun link      # registers the `tunnel` bin
```

`bun link` creates `~/.bun/bin/tunnel`. The official bun installer puts
that directory on your `PATH`; if your shell does not have it (e.g. bun from
Homebrew), symlink the command somewhere that is:

```bash
ln -s ~/.bun/bin/tunnel ~/.local/bin/tunnel
```

The command resolves `tunnels.json` relative to its own install location, so
it works from any directory (e.g. inside `siopin-web-api-v2`).

## Usage

```text
tunnel [status|open|close|help] [env] [--watch --json --quiet]

Commands:
  status         Show live state with end-to-end probes
  open [env]     Open the env's tunnels in the background (default: dev)
  close [env]    Close the env's tunnels (default: dev)
  help           Show this help

Flags:
  --watch        Repaint status every 2s (status only, needs a TTY)
  --json         Machine-readable status output (status only)
  --quiet        Print nothing on success; errors still shown
```

Examples:

```bash
tunnel open            # opens dev in the background
tunnel status          # ● open · 2h 13m + per-service latency
tunnel status --watch  # live-updating view, Ctrl+C to stop
tunnel status --json   # machine-readable, for scripts
tunnel close prod      # closes prod
```

`open` and `close` are idempotent: running them against an already
open/closed environment prints a message and exits 0.

## Configuration

`tunnels.json` (repo root) is the single source of truth:

```json
{
  "dev": {
    "host": "root@148.230.72.122",
    "label": "hostinger-vps",
    "services": [
      { "name": "db", "localPort": 5432, "remotePort": 15432 },
      { "name": "cache", "localPort": 6379, "remotePort": 16379 }
    ]
  }
}
```

- One top-level key per environment; the key is the env name used on the
  command line (`prod` has the same shape).
- `host` — the ssh target. `label` (optional) — shown in the status card and
  the footer.
- `services[]` — `name`, `localPort` (what your app connects to) and
  `remotePort` (the port on the VPS). Both envs use the standard local
  ports (5432, 6379) — dev forwards to VPS 15432/16379, prod to
  25432/26379. Only one env can be open at a time; switching is
  `tunnel close` then `tunnel open`.
- The file is validated on load: missing or malformed → exit 1, naming the
  path.
- Adding an environment or service is a data change — no code edits.

## Output legend

| Color | Meaning |
| --- | --- |
| green | open / up, latency < 50 ms |
| yellow | latency 50–149 ms |
| red | down, latency ≥ 150 ms |
| cyan | headers |
| dim | closed / secondary info |

Glyphs: `●` open · `○` closed · `✓` up · `✗` down.

Colors turn off automatically when output is piped or `NO_COLOR` is set.

## Troubleshooting

**`error: port 5432 is held by PID 1234 (postgres)`** — something else owns the local
port (usually a stale tunnel). Kill it with the printed fix:

```bash
lsof -ti :5432 | xargs kill
```

**Stale PID file** (crash, reboot): `status`, `close` and `open` detect it
automatically and clean `~/.local/state/vps-tunnel/<env>.pid`. By hand:

```bash
rm ~/.local/state/vps-tunnel/dev.pid
```

**First connection / host key** — run ssh once manually and accept the key
(same requirement as the original commands):

```bash
ssh root@148.230.72.122
```

**`tunnel: command not found`** — `bun link`'s directory is not on your
`PATH`; see the symlink in [Setup](#setup).

**Tunnel died while you were away** — `tunnel status` shows the env as
`○ closed` and removes the stale PID file; just `tunnel open` again.

## Development

```bash
bun run dev     # run from source (no args → help)
bunx tsc        # typecheck
```

| File | Role |
| --- | --- |
| `src/index.ts` | bootstrap: parse → load config → dispatch |
| `src/cli.ts` | command/flag registry, help, status rendering |
| `src/tunnel.ts` | ssh lifecycle: open/close, PID state, port checks |
| `src/probe.ts` | end-to-end service probes (redis/postgres) with RTT |
| `src/config.ts` | `tunnels.json` loading + validation |
| `src/ui.ts` | palette, glyphs, box tables, spinner |
