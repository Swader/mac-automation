import type { Artifact, CommandContext, CommonResult, FailureResult } from "./types";
import { expectedErrorFromUnknown } from "./errors";
import { homePath } from "./system";
import { appendFile } from "node:fs/promises";

export function isoNow(): string {
  return new Date().toISOString();
}

export function timestampForPath(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export async function ensureDir(path: string, mode?: number): Promise<void> {
  await Bun.$`mkdir -p ${path}`.quiet();
  if (mode !== undefined) await Bun.$`chmod ${mode.toString(8)} ${path}`.quiet();
}

export function defaultArtifactDir(command: string): string {
  const safe = command.replace(/[^a-z0-9_.-]+/gi, "-").replace(/^-+|-+$/g, "") || "manual";
  return homePath(`.automationhub/runs/manual/${timestampForPath()}-${safe}`);
}

export async function prepareArtifactDir(ctx: CommandContext): Promise<string> {
  const dir = ctx.options.artifactDir ?? defaultArtifactDir(ctx.command);
  if (!ctx.options.artifactDir) ctx.options.artifactDir = dir;
  await ensureDir(dir, 0o700);
  return dir;
}

export async function writeJsonArtifact(
  ctx: CommandContext,
  path: string,
  value: unknown,
  description?: string
): Promise<Artifact> {
  await ensureDir(dirname(path), 0o700);
  await Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
  const artifact: Artifact = {
    type: "json",
    path,
    retention: "kept",
    ...(description ? { description } : {})
  };
  ctx.artifacts.push(artifact);
  return artifact;
}

export async function writeMarkdownArtifact(
  ctx: CommandContext,
  path: string,
  markdown: string,
  description?: string
): Promise<Artifact> {
  await ensureDir(dirname(path), 0o700);
  await Bun.write(path, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  const artifact: Artifact = {
    type: "markdown",
    path,
    retention: "kept",
    ...(description ? { description } : {})
  };
  ctx.artifacts.push(artifact);
  return artifact;
}

export async function appendEvent(
  ctx: CommandContext,
  event: Record<string, unknown>
): Promise<void> {
  const dir = await prepareArtifactDir(ctx);
  const path = `${dir}/events.ndjson`;
  await ensureDir(dirname(path), 0o700);
  const line = JSON.stringify({ timestamp: isoNow(), command: ctx.command, ...event });
  await appendFile(path, `${line}\n`, { mode: 0o600 });
  if (!ctx.artifacts.some((artifact) => artifact.path === path)) {
    ctx.artifacts.push({
      type: "log",
      path,
      retention: "debug-only",
      description: "Structured run events"
    });
  }
}

export async function removeArtifacts(
  artifacts: Artifact[],
  predicate: (artifact: Artifact) => boolean
): Promise<Artifact[]> {
  const kept: Artifact[] = [];
  for (const artifact of artifacts) {
    if (predicate(artifact)) {
      try {
        await Bun.$`rm -f ${artifact.path}`.quiet();
      } catch {
        kept.push(artifact);
      }
    } else {
      kept.push(artifact);
    }
  }
  return kept;
}

export function makeSuccess(ctx: CommandContext, data?: unknown): CommonResult {
  const base = {
    ok: true,
    command: ctx.command,
    startedAt: ctx.startedAt,
    finishedAt: isoNow(),
    source: ctx.source,
    strategy: ctx.strategy,
    artifacts: ctx.artifacts,
    warnings: ctx.warnings
  } satisfies Omit<CommonResult, "data">;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return { ...base, ...withoutReservedEnvelopeKeys(data as Record<string, unknown>) } as CommonResult;
  }
  return { ...base, ...(data !== undefined ? { data } : {}) };
}

export async function persistResultArtifact(
  ctx: CommandContext,
  result: CommonResult | FailureResult
): Promise<void> {
  const dir = await prepareArtifactDir(ctx);
  const path = `${dir}/result.json`;
  const artifact: Artifact = {
    type: "json",
    path,
    retention: "kept",
    description: "Command result"
  };
  if (!ctx.artifacts.some((existing) => existing.path === path)) ctx.artifacts.push(artifact);
  result.artifacts = ctx.artifacts;
  await Bun.write(path, `${JSON.stringify(result, null, 2)}\n`);
}

export function makeFailure(ctx: CommandContext, error: unknown): FailureResult {
  const expected = expectedErrorFromUnknown(error);
  return {
    ok: false,
    command: ctx.command,
    startedAt: ctx.startedAt,
    finishedAt: isoNow(),
    source: ctx.source,
    strategy: ctx.strategy,
    artifacts: [...ctx.artifacts, ...(expected.artifacts ?? [])],
    warnings: ctx.warnings,
    error: expected.toPayload(),
    reason: expected.code
  };
}

export function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "." : path.slice(0, index);
}

function withoutReservedEnvelopeKeys(data: Record<string, unknown>): Record<string, unknown> {
  const reserved = new Set([
    "ok",
    "command",
    "startedAt",
    "finishedAt",
    "source",
    "strategy",
    "artifacts",
    "warnings",
    "error",
    "reason"
  ]);
  return Object.fromEntries(Object.entries(data).filter(([key]) => !reserved.has(key)));
}
