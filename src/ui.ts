import pc from "picocolors";

// Fixed semantic palette (spec): green = open/up, red = down,
// yellow = latency 50–149 ms, cyan = headers, dim = closed/secondary.
export const palette = {
  green: pc.green,
  red: pc.red,
  yellow: pc.yellow,
  cyan: pc.cyan,
  dim: pc.dim,
};

export const glyphs = {
  open: "●",
  closed: "○",
  up: "✓",
  down: "✗",
} as const;

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function visibleWidth(text: string): number {
  return text.replace(ANSI_PATTERN, "").length;
}

export function padEnd(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export function padStart(text: string, width: number): string {
  return " ".repeat(Math.max(0, width - visibleWidth(text))) + text;
}

// Latency coloring: green < 50 ms, yellow 50–149 ms, red ≥ 150 ms.
export function colorLatency(ms: number): string {
  const text = `${ms}ms`;
  if (ms < 50) return palette.green(text);
  if (ms < 150) return palette.yellow(text);
  return palette.red(text);
}

// Hand-rolled spinner (spec: picocolors stays the only dependency).
// Silent when stdout is not a TTY, so piped output stays clean.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;

export function startSpinner(label: string, enabled = true): { stop: () => void } {
  const active = enabled && process.stdout.isTTY;
  let frame = 0;
  const timer = setInterval(() => {
    if (!active) return;
    process.stdout.write(
      `\r\x1b[2K${palette.cyan(SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length])} ${label}`,
    );
  }, SPINNER_INTERVAL_MS);
  return {
    stop() {
      clearInterval(timer);
      if (active) process.stdout.write("\r\x1b[2K");
    },
  };
}

// Card-per-env box, matching the spec's reference rendering:
//   ╭─ dev ──────────── ● open · 2h 13m ─╮
//   │ db     15432 → 15432    18ms  ✓ up │
//   ╰────────────────────────────────────╯
// The title is a header (cyan); badge and rows arrive pre-colored.
export function card(title: string, badge: string, rows: string[]): string[] {
  const titlePart = ` ${palette.cyan(title)} `;
  const badgePart = badge ? ` ${badge} ` : "";
  const titleW = visibleWidth(titlePart);
  const badgeW = visibleWidth(badgePart);
  const rowsW = rows.reduce((max, row) => Math.max(max, visibleWidth(row)), 0);

  const headerMin = badge ? titleW + badgeW + 3 : titleW + 2;
  const innerW = Math.max(rowsW + 2, headerMin);
  const fill = badge ? innerW - titleW - badgeW - 2 : innerW - titleW - 1;

  const top = badge
    ? `╭─${titlePart}${"─".repeat(fill)}${badgePart}─╮`
    : `╭─${titlePart}${"─".repeat(fill)}╮`;
  const body = rows.map(
    (row) => `│ ${row}${" ".repeat(Math.max(0, innerW - 2 - visibleWidth(row)))} │`,
  );
  const bottom = `╰${"─".repeat(innerW)}╯`;
  return [top, ...body, bottom];
}
