import { readFileSync } from "node:fs";
import path from "node:path";

export interface TunnelService {
  name: string;
  localPort: number;
  remotePort: number;
}

export interface TunnelEnv {
  host: string;
  label?: string;
  services: TunnelService[];
}

export type TunnelsConfig = Record<string, TunnelEnv>;

// Resolved from this file's own location (never the cwd) so the globally
// installed command finds tunnels.json from any directory.
export const CONFIG_PATH = path.resolve(import.meta.dir, "..", "tunnels.json");

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function validate(data: unknown): TunnelsConfig {
  if (!isRecord(data) || Object.keys(data).length === 0) {
    throw new ConfigError(`expected a non-empty JSON object of environments in ${CONFIG_PATH}`);
  }
  const config: TunnelsConfig = {};
  for (const [envName, env] of Object.entries(data)) {
    if (!isRecord(env)) {
      throw new ConfigError(`environment "${envName}" must be an object (${CONFIG_PATH})`);
    }
    if (typeof env.host !== "string" || env.host.length === 0) {
      throw new ConfigError(`environment "${envName}" is missing a "host" string (${CONFIG_PATH})`);
    }
    if (env.label !== undefined && typeof env.label !== "string") {
      throw new ConfigError(`environment "${envName}" has a non-string "label" (${CONFIG_PATH})`);
    }
    if (!Array.isArray(env.services) || env.services.length === 0) {
      throw new ConfigError(`environment "${envName}" needs a non-empty "services" array (${CONFIG_PATH})`);
    }
    const services: TunnelService[] = [];
    for (const service of env.services) {
      if (!isRecord(service) || typeof service.name !== "string" || service.name.length === 0) {
        throw new ConfigError(`environment "${envName}" has a service without a "name" (${CONFIG_PATH})`);
      }
      if (!isPort(service.localPort)) {
        throw new ConfigError(`service "${service.name}" in "${envName}" has an invalid localPort (${CONFIG_PATH})`);
      }
      if (!isPort(service.remotePort)) {
        throw new ConfigError(`service "${service.name}" in "${envName}" has an invalid remotePort (${CONFIG_PATH})`);
      }
      services.push({ name: service.name, localPort: service.localPort, remotePort: service.remotePort });
    }
    config[envName] = {
      host: env.host,
      ...(typeof env.label === "string" ? { label: env.label } : {}),
      services,
    };
  }
  return config;
}

export function loadConfig(): TunnelsConfig {
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    throw new ConfigError(`config file not found: ${CONFIG_PATH}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`config file is not valid JSON: ${CONFIG_PATH} (${(error as Error).message})`);
  }
  return validate(data);
}
