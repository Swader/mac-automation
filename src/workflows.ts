import { realpathSync } from "node:fs";
import { readFile, symlink, unlink } from "node:fs/promises";
import { dirname as nodeDirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AutomationError } from "./errors";
import {
  dirname,
  ensureDir,
  isoNow,
  timestampForPath,
  writeJsonArtifact
} from "./artifacts";
import { linkedinNotifications } from "./linkedin";
import { homePath, runCommand } from "./system";
import type { AutomationResult, CommandContext } from "./types";

const WORKFLOW_ALLOWLIST = new Set(["notification-check"]);

export async function runWorkflow(
  parentCtx: CommandContext,
  name: string
): Promise<Record<string, unknown>> {
  validateWorkflowName(name);
  if (name !== "notification-check") {
    throw unsupportedWorkflow(name);
  }

  const runDir = homePath(`.automationhub/runs/${name}/${timestampForPath()}`);
  await ensureDir(runDir, 0o700);
  const ctx: CommandContext = {
    ...parentCtx,
    command: `workflow.run.${name}`,
    options: { ...parentCtx.options, artifactDir: runDir },
    artifacts: [],
    warnings: [],
    startedAt: isoNow()
  };
  let result: AutomationResult & Record<string, unknown>;
  try {
    const data = await linkedinNotifications(ctx);
    result = {
      ok: true,
      command: ctx.command,
      startedAt: ctx.startedAt,
      finishedAt: isoNow(),
      source: ctx.source,
      strategy: ctx.strategy,
      artifacts: ctx.artifacts,
      warnings: ctx.warnings,
      ...data
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = {
      ok: false,
      command: ctx.command,
      startedAt: ctx.startedAt,
      finishedAt: isoNow(),
      source: ctx.source,
      strategy: ctx.strategy,
      artifacts: ctx.artifacts,
      warnings: ctx.warnings,
      error: {
        code: error instanceof Error && "code" in error ? String(error.code) : "workflow_failed",
        message,
        remediation: "Inspect the workflow artifacts and rerun after fixing the underlying condition.",
        retrySafe: true
      },
      reason: error instanceof Error && "code" in error ? String(error.code) : "workflow_failed"
    };
    await writeWorkflowFailureSummary(runDir, name, message);
  }
  await Bun.write(`${runDir}/result.json`, `${JSON.stringify(result, null, 2)}\n`);
  await updateLatest(name, `${runDir}/result.json`, `${runDir}/summary.md`);
  parentCtx.artifacts.push(
    { type: "json", path: `${runDir}/result.json`, retention: "kept", description: "Workflow result" },
    { type: "markdown", path: `${runDir}/summary.md`, retention: "kept", description: "Workflow summary" }
  );
  parentCtx.warnings.push(...ctx.warnings);
  if (!result.ok) {
    const error = result.error;
    throw new AutomationError({
      code: error.code || "workflow_failed",
      message: `Workflow ${name} failed: ${error.message}`,
      remediation: error.remediation || "Inspect the workflow artifacts and rerun after fixing the underlying condition.",
      retrySafe: error.retrySafe ?? true,
      exitCode: 1,
      artifacts: parentCtx.artifacts.slice(-2),
      details: {
        resultPath: `${runDir}/result.json`,
        summaryPath: `${runDir}/summary.md`
      }
    });
  }
  return {
    workflow: name,
    resultPath: `${runDir}/result.json`,
    summaryPath: `${runDir}/summary.md`,
    latestJson: homePath(`.automationhub/latest/${name}.json`),
    latestMarkdown: homePath(`.automationhub/latest/${name}.md`),
    workflowOk: result.ok,
    notificationCount: Array.isArray(result.items) ? result.items.length : 0,
    hasNotifications: result.hasNotifications ?? false
  };
}

export async function runWorkflowFile(
  parentCtx: CommandContext,
  path: string
): Promise<Record<string, unknown>> {
  const recipe = parseWorkflowYaml(await readFile(path, "utf8"));
  validateWorkflowName(recipe.name);
  if (recipe.command !== "linkedin.notifications") {
    throw new AutomationError({
      code: "invalid_request",
      message: `Unsupported workflow command ${recipe.command}.`,
      remediation: "MVP workflow YAML supports command: linkedin.notifications.",
      retrySafe: false,
      exitCode: 5
    });
  }
  return runWorkflow(parentCtx, recipe.name);
}

export async function validateWorkflowFile(path: string): Promise<Record<string, unknown>> {
  const recipe = parseWorkflowYaml(await readFile(path, "utf8"));
  validateWorkflowName(recipe.name);
  return {
    valid: true,
    recipe,
    supported: recipe.command === "linkedin.notifications"
  };
}

export async function installLaunchdWorkflow(
  ctx: CommandContext,
  name: string,
  intervalMinutes: number
): Promise<Record<string, unknown>> {
  validateWorkflowName(name);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    throw new AutomationError({
      code: "invalid_request",
      message: "--interval-minutes must be an integer from 1 to 1440.",
      remediation: "Choose a bounded polling interval.",
      retrySafe: false,
      exitCode: 5
    });
  }

  const label = `com.automationhub.workflow.${name}`;
  const plistPath = homePath(`Library/LaunchAgents/${label}.plist`);
  const logsDir = homePath(".automationhub/logs");
  const programArguments = currentCliLaunchArguments(name);
  if (ctx.options.dryRun) {
    return {
      workflow: name,
      label,
      plistPath,
      intervalMinutes,
      programArguments,
      dryRun: true,
      loaded: false,
      message: "Dry run only. No LaunchAgent file was written or loaded."
    };
  }
  await ensureDir(dirname(plistPath), 0o700);
  await ensureDir(logsDir, 0o700);
  const plist = launchdPlist({
    label,
    intervalSeconds: intervalMinutes * 60,
    stdoutPath: `${logsDir}/${name}.out.log`,
    stderrPath: `${logsDir}/${name}.err.log`,
    programArguments
  });
  await Bun.write(plistPath, plist);
  await Bun.$`chmod 644 ${plistPath}`.quiet();
  const artifact = {
    type: "plist" as const,
    path: plistPath,
    retention: "kept" as const,
    description: "launchd agent plist"
  };
  ctx.artifacts.push(artifact);

  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!Number.isInteger(uid)) {
    throw new AutomationError({
      code: "invalid_environment",
      message: "Cannot determine the current macOS user id for launchd bootstrap.",
      remediation: "Run the command from a normal local user session.",
      retrySafe: false,
      exitCode: 1
    });
  }
  const bootout = await runCommand("/bin/launchctl", [
    "bootout",
    `gui/${uid}`,
    plistPath
  ]);
  if (
    bootout.exitCode !== 0 &&
    !/No such process|service is not loaded|Could not find specified service|Input\/output error/i.test(bootout.stderr)
  ) {
    throw new AutomationError({
      code: "launchd_reload_failed",
      message: bootout.stderr.trim() || "launchctl bootout failed.",
      remediation: "Unload the existing LaunchAgent manually or fix launchd state before reinstalling.",
      retrySafe: true,
      exitCode: 1
    });
  }
  const bootstrap = await runCommand("/bin/launchctl", [
    "bootstrap",
    `gui/${uid}`,
    plistPath
  ]);
  if (bootstrap.exitCode !== 0) {
    throw new AutomationError({
      code: "launchd_reload_failed",
      message: bootstrap.stderr.trim() || "launchctl bootstrap failed.",
      remediation:
        "The plist was written, but launchd did not load it. Inspect the plist and load it manually after fixing the error.",
      retrySafe: true,
      exitCode: 1,
      artifacts: [artifact]
    });
  }
  return {
    workflow: name,
    label,
    plistPath,
    intervalMinutes,
    programArguments,
    loaded: bootstrap.exitCode === 0
  };
}

export async function workflowLast(name: string): Promise<Record<string, unknown>> {
  validateWorkflowName(name);
  const jsonPath = homePath(`.automationhub/latest/${name}.json`);
  const mdPath = homePath(`.automationhub/latest/${name}.md`);
  let result: unknown = null;
  let summary: string | null = null;
  try {
    result = JSON.parse(await readFile(jsonPath, "utf8"));
  } catch {
    throw new AutomationError({
      code: "target_not_found",
      message: `No latest result exists for workflow ${name}.`,
      remediation: `Run automationctl workflow run ${name} first.`,
      retrySafe: true,
      exitCode: 3
    });
  }
  try {
    summary = await readFile(mdPath, "utf8");
  } catch {
    summary = null;
  }
  return { workflow: name, resultPath: jsonPath, summaryPath: mdPath, result, summary };
}

export function validateWorkflowName(name: string): void {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || name.startsWith(".") || name.includes("..")) {
    throw new AutomationError({
      code: "invalid_request",
      message: "Workflow name is invalid.",
      remediation: "Use a simple allowlisted workflow name such as notification-check.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (!WORKFLOW_ALLOWLIST.has(name)) {
    throw unsupportedWorkflow(name);
  }
}

function unsupportedWorkflow(name: string): AutomationError {
  return new AutomationError({
    code: "invalid_request",
    message: `Workflow ${name} is not supported by the MVP.`,
    remediation: "Use notification-check or add a workflow recipe before installing it.",
    retrySafe: false,
    exitCode: 5
  });
}

async function updateLatest(name: string, resultPath: string, summaryPath: string): Promise<void> {
  const latestDir = homePath(".automationhub/latest");
  await ensureDir(latestDir, 0o700);
  await Bun.write(`${latestDir}/${name}.json`, await Bun.file(resultPath).text());
  try {
    await Bun.write(`${latestDir}/${name}.md`, await Bun.file(summaryPath).text());
  } catch {
    // Summary creation is best-effort for future workflows.
  }
  await refreshSymlink(`${latestDir}/${name}.latest-result.json`, resultPath);
}

async function writeWorkflowFailureSummary(
  runDir: string,
  name: string,
  message: string
): Promise<void> {
  await Bun.write(
    `${runDir}/summary.md`,
    [`# ${name}`, "", "Workflow failed.", "", message].join("\n")
  );
}

async function refreshSymlink(path: string, target: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Missing symlink is fine.
  }
  try {
    await symlink(target, path);
  } catch {
    // Some filesystems block symlinks. The copied latest JSON remains authoritative.
  }
}

function currentCliLaunchArguments(workflowName: string): string[] {
  const bun = absolutizeExistingPath(process.execPath);
  const cliScript = absolutizeExistingPath(resolve(nodeDirname(fileURLToPath(import.meta.url)), "cli.ts"));
  return [
    bun,
    cliScript,
    "workflow",
    "run",
    workflowName,
    "--json"
  ];
}

function absolutizeExistingPath(path: string): string {
  if (!path) return path;
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

function launchdPlist(input: {
  label: string;
  intervalSeconds: number;
  stdoutPath: string;
  stderrPath: string;
  programArguments: string[];
}): string {
  const args = input.programArguments.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>${input.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(input.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(input.stderrPath)}</string>
</dict>
</plist>
`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseWorkflowYaml(text: string): { name: string; command: string } {
  const fields = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z0-9_-]+):\s*["']?([^"']+)["']?\s*$/);
    if (match) fields.set(match[1]!, match[2]!.trim());
  }
  const name = fields.get("name");
  const command = fields.get("command");
  if (!name || !command) {
    throw new AutomationError({
      code: "invalid_request",
      message: "Workflow YAML must include name and command.",
      remediation: "Example: name: notification-check; command: linkedin.notifications",
      retrySafe: false,
      exitCode: 5
    });
  }
  return { name, command };
}
