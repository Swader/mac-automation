import { AutomationError, edgeJsDisabledError } from "./errors";

export interface CommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function runCommand(
  cmd: string,
  args: string[] = [],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}
): Promise<CommandOutput> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, options.env ?? {});
  const spawnOptions: Parameters<typeof Bun.spawn>[1] = {
    env,
    stdout: "pipe",
    stderr: "pipe"
  };
  if (options.cwd) spawnOptions.cwd = options.cwd;
  const proc = Bun.spawn([cmd, ...args], spawnOptions);

  const timeout = options.timeoutMs
    ? setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {
          // Process may already have exited.
        }
      }, options.timeoutMs)
    : undefined;

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
    new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
    proc.exited
  ]);

  if (timeout) clearTimeout(timeout);
  return { stdout, stderr, exitCode };
}

export async function requireCommand(
  cmd: string,
  args: string[] = [],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string>; remediation?: string } = {}
): Promise<string> {
  const output = await runCommand(cmd, args, options);
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "command_failed",
      message: `${cmd} exited with ${output.exitCode}: ${output.stderr.trim() || output.stdout.trim()}`,
      remediation: options.remediation ?? "Run with --verbose and inspect stderr for the underlying tool failure.",
      retrySafe: true,
      exitCode: 1,
      details: { cmd, args, stderr: output.stderr.trim() }
    });
  }
  return output.stdout;
}

export async function osascript(source: string, args: string[] = [], timeoutMs = 10_000): Promise<string> {
  const output = await runCommand("osascript", ["-e", source, ...args], { timeoutMs });
  if (output.exitCode !== 0) {
    const combined = `${output.stderr}\n${output.stdout}`;
    if (/-1743|not authorized to send Apple events|Not authorized to send Apple events/i.test(combined)) {
      throw new AutomationError({
        code: "permission_missing_automation",
        message: combined.trim() || "macOS Automation permission is missing.",
        remediation:
          "Grant Automation permission for the terminal/Codex app to control the target app in System Settings > Privacy & Security > Automation.",
        retrySafe: true,
        exitCode: 2
      });
    }
    if (
      /JavaScript.*Apple Events|execute javascript|not allowed/i.test(combined)
    ) {
      throw edgeJsDisabledError(combined.trim());
    }
    if (/Application isn't running|Can.?t get application/i.test(combined)) {
      throw new AutomationError({
        code: "edge_not_running",
        message: "Microsoft Edge is not running.",
        remediation: "Open Microsoft Edge or use a command that opens the target URL first.",
        retrySafe: true,
        exitCode: 3
      });
    }
    throw new AutomationError({
      code: "apple_events_failed",
      message: combined.trim() || "Apple Events command failed.",
      remediation: "Check macOS Automation permissions and rerun the command.",
      retrySafe: true,
      exitCode: 1
    });
  }
  return output.stdout.trimEnd();
}

export async function existsOnPath(binary: string): Promise<boolean> {
  const output = await runCommand("/usr/bin/which", [binary], { timeoutMs: 2_000 });
  return output.exitCode === 0;
}

export function homePath(pathFromHome: string): string {
  const home = process.env.HOME;
  if (!home) {
    throw new AutomationError({
      code: "invalid_environment",
      message: "HOME is not set.",
      remediation: "Run automationctl from a normal user session with HOME set.",
      retrySafe: false,
      exitCode: 1
    });
  }
  return `${home}/${pathFromHome.replace(/^\/+/, "")}`;
}
