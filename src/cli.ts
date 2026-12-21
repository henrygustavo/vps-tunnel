import type { TunnelsConfig, TunnelEnv } from "./config";
import { probe } from "./probe";
import {
  closeTunnel,
  isTunnelSsh,
  openTunnel,
  readPidFile,
  removePidFile,
  tunnelUptimeSeconds,
} from "./tunnel";
import { card, colorLatency, glyphs, padEnd, padStart, palette } from "./ui";

/** Environment used when `open`/`close` get no env argument (spec default). */
export const DEFAULT_ENV = "dev";
export const DEFAULT_COMMAND = "help";

const TAGLINE = "tunnel — open, close and check the VPS db/cache SSH tunnels";
const SUMMARY_COLUMN = 15; // help columns align their descriptions here
const EXAMPLE_COMMAND_COLUMN = 27; // help examples align their comments here
const WATCH_INTERVAL_MS = 2_000;
const CLEAR_SCREEN = "\x1b[2J\x1b[H";

export interface FlagSet {
  quiet: boolean;
  watch: boolean;
  json: boolean;
}

interface Command {
  name: string;
  usage: string;
  summary: string;
  run: (config: TunnelsConfig, positionals: string[], flags: FlagSet) => void | Promise<void>;
}

interface Flag {
  key: keyof FlagSet;
  summary: string;
  /** Commands this flag is valid for; omitted = every command. */
  appliesTo?: readonly string[];
}

// Single source of truth for the command surface: dispatch, the usage line,
// the help screen and flag validation all render from these lists.
// Adding a command or flag = one entry.
const COMMANDS: Command[] = [
  {
    name: "status",
    usage: "status",
    summary: "Show live state with end-to-end probes",
    run: (config, _positionals, flags) => printStatus(config, flags),
  },
  {
    name: "open",
    usage: "open [env]",
    summary: `Open the env's tunnels in the background (default: ${DEFAULT_ENV})`,
    run: (config, positionals, flags) => runEnvCommand(config, positionals, flags, openTunnel),
  },
  {
    name: "close",
    usage: "close [env]",
    summary: `Close the env's tunnels (default: ${DEFAULT_ENV})`,
    run: (config, positionals, flags) => runEnvCommand(config, positionals, flags, closeTunnel),
  },
  {
    name: "help",
    usage: "help",
    summary: "Show this help",
    run: (config, _positionals, flags) => {
      if (!flags.quiet) printHelp(config);
    },
  },
];

const FLAGS: Flag[] = [
  { key: "watch", summary: "Repaint status every 2s (status only, needs a TTY)", appliesTo: ["status"] },
  { key: "json", summary: "Machine-readable status output (status only)", appliesTo: ["status"] },
  { key: "quiet", summary: "Print nothing on success; errors still shown" },
];

export function usageLine(): string {
  const names = COMMANDS.map((command) => command.name).join("|");
  const flags = FLAGS.map((flag) => `--${flag.key}`).join(" ");
  return `tunnel [${names}] [env] [${flags}]`;
}

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((command) => command.name === name);
}

export function parseCommandArgs(
  commandName: string,
  args: string[],
): { positionals: string[]; flags: FlagSet } {
  const positionals: string[] = [];
  const flags: FlagSet = { quiet: false, watch: false, json: false };

  for (const arg of args) {
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const flag = FLAGS.find((candidate) => `--${candidate.key}` === arg);
    if (!flag) {
      console.error(`error: unknown flag "${arg}"`);
      console.error(`flags: ${FLAGS.map((candidate) => `--${candidate.key}`).join(" ")}`);
      process.exit(1);
    }
    if (flag.appliesTo && !flag.appliesTo.includes(commandName)) {
      console.error(`error: ${arg} only applies to: ${flag.appliesTo.join(", ")}`);
      process.exit(1);
    }
    flags[flag.key] = true;
  }
  return { positionals, flags };
}

function resolveEnv(config: TunnelsConfig, envName: string): TunnelEnv {
  const env = config[envName];
  if (!env) {
    console.error(`error: unknown env "${envName}" — valid envs: ${Object.keys(config).join(", ")}`);
    process.exit(1);
  }
  return env;
}

function runEnvCommand(
  config: TunnelsConfig,
  positionals: string[],
  flags: FlagSet,
  run: (envName: string, env: TunnelEnv, quiet: boolean) => Promise<void>,
): Promise<void> {
  const [envName = DEFAULT_ENV] = positionals;
  return run(envName, resolveEnv(config, envName), flags.quiet);
}

function servicePorts(env: TunnelEnv): string {
  return env.services.map((service) => service.localPort).join(", ");
}

function exampleLines(config: TunnelsConfig): string[] {
  const envs = Object.keys(config);
  const defaultEnv = envs.includes(DEFAULT_ENV) ? DEFAULT_ENV : envs[0];
  const openExamples = envs.map((env) => {
    const invocation = `tunnel open${env === defaultEnv ? "" : ` ${env}`}`;
    const opens = `# opens ${env} (${servicePorts(config[env])})`;
    return `${invocation.padEnd(EXAMPLE_COMMAND_COLUMN)}${opens}`;
  });
  return [...openExamples, "tunnel status --watch", `tunnel close ${defaultEnv}`];
}

function printHelp(config: TunnelsConfig): void {
  console.log(TAGLINE);
  console.log();
  console.log(palette.cyan("Usage:"));
  console.log(`  ${usageLine()}`);
  console.log();
  console.log(palette.cyan("Commands:"));
  for (const command of COMMANDS) {
    console.log(`  ${command.usage.padEnd(SUMMARY_COLUMN)}${command.summary}`);
  }
  console.log();
  console.log(palette.cyan("Flags:"));
  for (const flag of FLAGS) {
    console.log(`  ${`--${flag.key}`.padEnd(SUMMARY_COLUMN)}${flag.summary}`);
  }
  console.log();
  console.log(`${palette.cyan("Environments:")} ${Object.keys(config).map(palette.cyan).join(", ")}`);
  console.log();
  console.log(palette.cyan("Examples:"));
  for (const line of exampleLines(config)) {
    console.log(`  ${line}`);
  }
}

interface ServiceStatus {
  name: string;
  localPort: number;
  remotePort: number;
  state: "up" | "down" | "closed";
  latencyMs: number | null;
}

interface EnvStatus {
  name: string;
  host: string;
  label?: string;
  open: boolean;
  uptimeSeconds: number | null;
  services: ServiceStatus[];
}

async function envStatus(name: string, env: TunnelEnv): Promise<EnvStatus> {
  const pid = readPidFile(name);
  const open = pid !== null && isTunnelSsh(pid);
  if (pid !== null && !open) removePidFile(name); // stale: dead or foreign pid

  const base = { name, host: env.host, ...(env.label !== undefined ? { label: env.label } : {}) };
  if (!open) {
    return {
      ...base,
      open: false,
      uptimeSeconds: null,
      services: env.services.map((service) => ({ ...service, state: "closed", latencyMs: null })),
    };
  }

  const results = await Promise.all(env.services.map((service) => probe(service)));
  return {
    ...base,
    open: true,
    uptimeSeconds: tunnelUptimeSeconds(name),
    services: env.services.map((service, index) => ({
      ...service,
      state: results[index].up ? "up" : "down",
      latencyMs: results[index].latencyMs,
    })),
  };
}

async function gatherStatuses(
  config: TunnelsConfig,
): Promise<{ checkedAt: Date; statuses: EnvStatus[] }> {
  const checkedAt = new Date();
  const statuses = await Promise.all(
    Object.entries(config).map(([name, env]) => envStatus(name, env)),
  );
  return { checkedAt, statuses };
}

function formatUptime(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function formatClock(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderEnvCard(status: EnvStatus): string {
  const badge = status.open
    ? `${palette.green(`${glyphs.open} open`)}${
        status.uptimeSeconds !== null ? ` ${palette.dim(`· ${formatUptime(status.uptimeSeconds)}`)}` : ""
      }`
    : palette.dim(`${glyphs.closed} closed`);

  const tunnels = status.services.map((service) => `${service.localPort} → ${service.remotePort}`);
  const latencies = status.services.map((service) =>
    service.latencyMs !== null ? `${service.latencyMs}ms` : "—",
  );
  const nameWidth = Math.max(...status.services.map((service) => service.name.length));
  const tunnelWidth = Math.max(...tunnels.map((tunnel) => tunnel.length));
  const latencyWidth = Math.max(...latencies.map((latency) => latency.length));

  const rows = status.services.map((service, index) => {
    const latency =
      service.latencyMs !== null ? colorLatency(service.latencyMs) : palette.dim("—");
    const state =
      service.state === "up"
        ? palette.green(`${glyphs.up} up`)
        : service.state === "down"
          ? palette.red(`${glyphs.down} down`)
          : palette.dim("closed");
    return `${padEnd(service.name, nameWidth)}  ${padEnd(tunnels[index], tunnelWidth)}    ${padStart(latency, latencyWidth)}  ${state}`;
  });

  return card(status.name, badge, rows).join("\n");
}

function statusFooter(statuses: EnvStatus[], checkedAt: Date): string {
  const openCount = statuses.filter((status) => status.open).length;
  const tunnels = `${openCount} tunnel${openCount === 1 ? "" : "s"} open`;
  const endpoints = [
    ...new Set(
      statuses.map((status) => {
        const address = status.host.split("@").at(-1) ?? status.host;
        return status.label ? `${status.label} (${address})` : `(${address})`;
      }),
    ),
  ];
  return `last checked ${formatClock(checkedAt)} · ${tunnels} · ${endpoints.join(", ")}`;
}

function renderFrame(statuses: EnvStatus[], checkedAt: Date): string {
  return [...statuses.map(renderEnvCard), palette.dim(statusFooter(statuses, checkedAt))].join("\n");
}

function statusJson(statuses: EnvStatus[], checkedAt: Date): string {
  return JSON.stringify(
    {
      checkedAt: checkedAt.toISOString(),
      envs: statuses.map((status) => ({
        env: status.name,
        state: status.open ? "open" : "closed",
        uptimeSeconds: status.uptimeSeconds,
        services: status.services.map((service) => ({
          name: service.name,
          localPort: service.localPort,
          state: service.state,
          latencyMs: service.latencyMs,
        })),
      })),
    },
    null,
    2,
  );
}

async function watchStatus(config: TunnelsConfig): Promise<void> {
  if (!process.stdout.isTTY) {
    console.error("error: --watch requires an interactive terminal (TTY)");
    process.exit(1);
  }

  let rendering = false;
  const render = async (): Promise<void> => {
    if (rendering) return; // never overlap frames (spec: no flicker)
    rendering = true;
    try {
      const { checkedAt, statuses } = await gatherStatuses(config);
      // One write per frame: clear screen, home cursor, draw.
      process.stdout.write(`${CLEAR_SCREEN}${renderFrame(statuses, checkedAt)}\n`);
    } finally {
      rendering = false;
    }
  };

  await render();
  setInterval(() => void render(), WATCH_INTERVAL_MS);
  await new Promise<never>(() => {}); // stay alive until Ctrl+C
}

async function printStatus(config: TunnelsConfig, flags: FlagSet): Promise<void> {
  if (flags.json) {
    const { checkedAt, statuses } = await gatherStatuses(config);
    console.log(statusJson(statuses, checkedAt));
    return;
  }
  if (flags.quiet) return;
  if (flags.watch) {
    await watchStatus(config);
    return;
  }
  const { checkedAt, statuses } = await gatherStatuses(config);
  console.log(renderFrame(statuses, checkedAt));
}
