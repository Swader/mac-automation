import type { GlobalOptions, ParsedArgv } from "./types";

const BOOLEAN_FLAGS = new Set([
  "json",
  "verbose",
  "dry-run",
  "require-confirmation",
  "confirm-public-write",
  "keep-artifacts",
  "log-content",
  "include-private-details",
  "all",
  "active",
  "reuse-tab",
  "allow-mutate",
  "close-after-dry-run",
  "first",
  "full-screen",
  "keep-ax-artifact",
  "test"
]);

export function parseArgv(argv: string[]): ParsedArgv {
  const tokens: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--") || arg === "--") {
      tokens.push(arg);
      continue;
    }

    const raw = arg.slice(2);
    const eq = raw.indexOf("=");
    if (eq !== -1) {
      flags.set(raw.slice(0, eq), raw.slice(eq + 1));
      continue;
    }

    if (BOOLEAN_FLAGS.has(raw)) {
      flags.set(raw, true);
      continue;
    }

    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags.set(raw, next);
      i += 1;
    } else {
      flags.set(raw, true);
    }
  }

  return { tokens, flags };
}

export function getFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : undefined;
  return undefined;
}

export function getBoolean(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true || flags.get(name) === "true";
}

export function getNumberFlag(
  flags: Map<string, string | boolean>,
  name: string,
  fallback?: number
): number | undefined {
  const raw = getFlag(flags, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function globalOptions(flags: Map<string, string | boolean>): GlobalOptions {
  const artifactDir = getFlag(flags, "artifact-dir");
  return {
    json: getBoolean(flags, "json"),
    verbose: getBoolean(flags, "verbose"),
    ...(artifactDir ? { artifactDir } : {}),
    dryRun: getBoolean(flags, "dry-run"),
    requireConfirmation: getBoolean(flags, "require-confirmation"),
    confirmPublicWrite: getBoolean(flags, "confirm-public-write"),
    keepArtifacts: getBoolean(flags, "keep-artifacts"),
    logContent: getBoolean(flags, "log-content"),
    includePrivateDetails: getBoolean(flags, "include-private-details"),
    closeAfterDryRun: getBoolean(flags, "close-after-dry-run")
  };
}
