import net from "node:net";
import type { TunnelService } from "./config";

const PROBE_TIMEOUT_MS = 2_000;
const LOCALHOST = "127.0.0.1";

export interface ProbeResult {
  up: boolean;
  latencyMs: number | null;
}

interface Protocol {
  /** Sent as soon as the socket connects. Absent = plain TCP connect. */
  payload?: Buffer;
}

// Service name → handshake. Any reply within the timeout proves the service
// answered through the tunnel. Services without an entry fall back to a plain
// TCP connect (best effort until a handshake is added for them).
const PROTOCOLS: Record<string, Protocol> = {
  db: { payload: sslRequest() },
  cache: { payload: Buffer.from("PING\r\n") },
};

/** Postgres SSLRequest: Int32 length (8), Int32 code (80877103). */
function sslRequest(): Buffer {
  const packet = Buffer.alloc(8);
  packet.writeInt32BE(8, 0);
  packet.writeInt32BE(80877103, 4);
  return packet;
}

export function probe(service: TunnelService): Promise<ProbeResult> {
  const protocol = PROTOCOLS[service.name] ?? {};
  const startedAt = performance.now();

  return new Promise((resolve) => {
    const socket = net.connect({ host: LOCALHOST, port: service.localPort });
    let settled = false;

    const settle = (up: boolean): void => {
      if (settled) return;
      settled = true;
      const latencyMs = Math.round(performance.now() - startedAt);
      socket.destroy();
      resolve({ up, latencyMs: up ? latencyMs : null });
    };

    socket.setTimeout(PROBE_TIMEOUT_MS, () => settle(false));
    socket.once("error", () => settle(false)); // refusal or reset = down
    socket.once("connect", () => {
      if (protocol.payload) {
        socket.write(protocol.payload);
      } else {
        settle(true);
      }
    });
    if (protocol.payload) {
      socket.once("data", () => settle(true)); // any reply = the service answered
    }
  });
}
