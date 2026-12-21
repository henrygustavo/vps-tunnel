import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TunnelEnv } from "./config";
import { palette, startSpinner } from "./ui";

const SSH_COMMAND = "ssh";
const LSOF_COMMAND = "lsof";
const LOOPBACK = "127.0.0.1";
const SSH_OPTIONS = ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30"];
const PID_STATE_DIR = path.join(os.homedir(), ".local", "state", "vps-tunnel");
const START_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;

interface StartProblem {
  lines: string[];
}

export function pidPath(envName: string): string {
  return path.join(PID_STATE_DIR, `${envName}.pid`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** PID stored in the env's pid file, or null when the file is missing or invalid. */
export function readPidFile(envName: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(pidPath(envName), "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function servicePorts(env: TunnelEnv): number[] {
  return env.services.map((service) => service.localPort);
}

function serviceSummary(env: TunnelEnv): string {
  return env.services.map((service) => `${service.name} ${service.localPort}`).join(", ");
}

function buildSshArgs(env: TunnelEnv): string[] {
  const forwards = env.services.flatMap((service) => [
    "-L",
    `${service.localPort}:${LOOPBACK}:${service.remotePort}`,
  ]);
  return [...SSH_OPTIONS, ...forwards, env.host];
}

/** PIDs of every process LISTENING on the port (any address). */
function listenerPids(port: number): number[] {
  try {
    const out = execFileSync(LSOF_COMMAND, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (!out) return [];
    return out
      .split("\n")
      .map((line) => Number.parseInt(line, 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // lsof exits non-zero when nothing listens on the port
  }
}

/** Full command line of a process, or null when it no longer exists. */
function commandLine(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** True when the pid is alive and is one of our `ssh -N` tunnel processes. */
export function isTunnelSsh(pid: number): boolean {
  const command = commandLine(pid);
  return command !== null && command.includes(`${SSH_COMMAND} -N`);
}

/** Seconds since the pid file was written (= tunnel start time), or null. */
export function tunnelUptimeSeconds(envName: string): number | null {
  try {
    const { mtimeMs } = statSync(pidPath(envName));
    return Math.max(0, Math.round((Date.now() - mtimeMs) / 1000));
  } catch {
    return null;
  }
}

/** First listener on any port that is not our own ssh, if one exists. */
function firstForeignListener(
  ports: number[],
  ownPid: number | undefined,
): { port: number; pid: number } | null {
  for (const port of ports) {
    const foreign = listenerPids(port).find((pid) => pid !== ownPid);
    if (foreign !== undefined) return { port, pid: foreign };
  }
  return null;
}

/** Short process name for a pid (first token of its command line), e.g. `postgres`. */
function processName(pid: number): string | null {
  const command = commandLine(pid);
  if (command === null) return null;
  const executable = command.split(" ")[0];
  return executable ? path.basename(executable) : null;
}

function heldPortLines(port: number, pid: number): string[] {
  const name = processName(pid);
  const holder = name ? `PID ${pid} (${name})` : `PID ${pid}`;
  return [`error: port ${port} is held by ${holder}`, `fix:   lsof -ti :${port} | xargs kill`];
}

/** Fail fast before spawning anything when a foreign process owns a local port. */
function ensurePortsFree(ports: number[]): void {
  const foreign = firstForeignListener(ports, undefined);
  if (foreign) {
    for (const line of heldPortLines(foreign.port, foreign.pid)) console.error(line);
    process.exit(1);
  }
}

function killQuietly(child: ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
}

export function removePidFile(envName: string): void {
  try {
    rmSync(pidPath(envName), { force: true });
  } catch {
    // nothing to remove
  }
}

function spawnTunnel(envName: string, env: TunnelEnv): ChildProcess {
  const child = spawn(SSH_COMMAND, buildSshArgs(env), { detached: true, stdio: "ignore" });
  child.unref();
  if (child.pid === undefined) return child; // spawn error surfaces via "error"; the wait loop reports it
  try {
    mkdirSync(PID_STATE_DIR, { recursive: true });
    writeFileSync(pidPath(envName), String(child.pid));
  } catch (error) {
    killQuietly(child);
    console.error(`error: cannot write ${pidPath(envName)}: ${(error as Error).message}`);
    process.exit(1);
  }
  return child;
}

function waitUntilUp(
  child: ChildProcess,
  envName: string,
  env: TunnelEnv,
  ports: number[],
): Promise<StartProblem | null> {
  const deadline = Date.now() + START_TIMEOUT_MS;

  return new Promise((resolve) => {
    const finish = (problem: StartProblem | null): void => {
      clearInterval(poll);
      resolve(problem);
    };

    child.on("error", (error: Error) => {
      finish({ lines: [`error: could not start ssh: ${error.message}`] });
    });

    child.on("exit", (code: number | null) => {
      const held = problemFromForeignHolder(ports, child.pid);
      finish(
        held ?? {
          lines: [
            `error: ssh exited (code ${code ?? "signal"}) before ${envName} was up`,
            `hint:  run \`ssh ${env.host}\` once to check keys/known_hosts`,
          ],
        },
      );
    });

    const poll = setInterval(() => {
      const ownPid = child.pid;
      if (ownPid !== undefined && ports.every((port) => listenerPids(port).includes(ownPid))) {
        finish(null); // our ssh is listening on every local port
        return;
      }
      if (Date.now() >= deadline) {
        const held = problemFromForeignHolder(ports, ownPid);
        finish(
          held ?? {
            lines: [
              `error: timed out after ${START_TIMEOUT_MS / 1000}s waiting for the ${envName} tunnels`,
            ],
          },
        );
      }
    }, POLL_INTERVAL_MS);
  });
}

function problemFromForeignHolder(ports: number[], ownPid: number | undefined): StartProblem | null {
  const foreign = firstForeignListener(ports, ownPid);
  return foreign ? { lines: heldPortLines(foreign.port, foreign.pid) } : null;
}

export async function openTunnel(envName: string, env: TunnelEnv, quiet = false): Promise<void> {
  const ports = servicePorts(env);

  // Idempotency first: an alive tunnel must not be flagged as a foreign
  // port holder by the pre-flight check below.
  const existingPid = readPidFile(envName);
  if (existingPid !== null && isTunnelSsh(existingPid)) {
    if (!quiet) console.log(`${palette.green(`${envName} already open`)} (pid ${existingPid})`);
    return;
  }
  if (existingPid !== null) removePidFile(envName); // stale: dead or foreign pid

  ensurePortsFree(ports);

  const child = spawnTunnel(envName, env);
  const summary = serviceSummary(env);
  const spinner = startSpinner(`opening ${envName}: ${summary}`, !quiet);
  const problem = await waitUntilUp(child, envName, env, ports);
  spinner.stop();

  if (problem) {
    killQuietly(child);
    removePidFile(envName);
    for (const line of problem.lines) console.error(line);
    process.exit(1);
  }
  if (!quiet) console.log(`${palette.green(`${envName} up`)}: ${summary}`);
}

async function waitUntilPortsReleased(ports: number[]): Promise<boolean> {
  const deadline = Date.now() + CLOSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (ports.every((port) => listenerPids(port).length === 0)) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

export async function closeTunnel(envName: string, env: TunnelEnv, quiet = false): Promise<void> {
  const pid = readPidFile(envName);
  if (pid === null) {
    if (!quiet) console.log(`${envName} is not open`);
    return;
  }
  if (!isTunnelSsh(pid)) {
    removePidFile(envName);
    if (!quiet) console.log(`${envName} was not open (stale pid file removed)`);
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone — the port wait below settles it
  }

  const ports = servicePorts(env);
  if (!(await waitUntilPortsReleased(ports))) {
    console.error(
      `error: ${envName} did not close within ${CLOSE_TIMEOUT_MS / 1000}s (pid ${pid} still listening)`,
    );
    process.exit(1);
  }

  removePidFile(envName);
  if (!quiet) console.log(palette.dim(`${envName} closed`));
}
