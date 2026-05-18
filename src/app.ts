import { AutomationError } from "./errors";
import { appendEvent, prepareArtifactDir } from "./artifacts";
import { runCommand, osascript } from "./system";
import { axSearch, axSnapshot, inputClick, inputType, screenScreenshot } from "./primitives";
import type { Artifact, CommandContext } from "./types";

const APP_SNAPSHOT_SCRIPT = `
on run argv
  set targetBundle to item 1 of argv
  set us to ASCII character 31
  set rs to ASCII character 30
  tell application "System Events"
    set matches to application processes whose bundle identifier is targetBundle
    if (count of matches) is 0 then return ""
    set proc to item 1 of matches
    set frontmost of proc to true
    set rows to {}
    repeat with w in windows of proc
      set wName to ""
      set wRole to ""
      set wSubrole to ""
      set wPosition to ""
      set wSize to ""
      try
        set wName to name of w as text
      end try
      try
        set wRole to role of w as text
      end try
      try
        set wSubrole to subrole of w as text
      end try
      try
        set wPosition to position of w as text
      end try
      try
        set wSize to size of w as text
      end try
      set end of rows to (wName & us & wRole & us & wSubrole & us & wPosition & us & wSize)
    end repeat
  end tell
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to rs
  set output to rows as text
  set AppleScript's text item delimiters to oldDelims
  return output
end run
`;

export async function appSnapshot(
  ctx: CommandContext,
  bundleId: string
): Promise<Record<string, unknown>> {
  ctx.source = "macos-accessibility";
  ctx.strategy = "system-events-ax";
  validateBundleId(bundleId);
  const raw = await osascript(APP_SNAPSHOT_SCRIPT, [bundleId], 10_000);
  if (!raw.trim()) {
    throw new AutomationError({
      code: "target_not_found",
      message: `No running app was found for bundle id ${bundleId}.`,
      remediation: "Launch the app first or pass the correct --bundle-id.",
      retrySafe: true,
      exitCode: 3
    });
  }
  const windows = raw.split("\x1e").filter(Boolean).map((line, index) => {
    const [name, role, subrole, position, size] = line.split("\x1f");
    return { index, name, role, subrole, position, size };
  });
  await appendEvent(ctx, { event: "app.snapshot", bundleId, windowCount: windows.length });
  return { bundleId, windows };
}

export async function appSmoke(
  ctx: CommandContext,
  options: {
    project?: string;
    workspace?: string;
    scheme: string;
    destination?: string;
    bundleId?: string;
    appPath?: string;
    tapId?: string;
    typeId?: string;
    text?: string;
    runTests?: boolean;
  }
): Promise<Record<string, unknown>> {
  ctx.source = "xcodebuild";
  ctx.strategy = "xcodebuild-build";
  if (!options.project && !options.workspace) {
    throw new AutomationError({
      code: "invalid_request",
      message: "app smoke requires --project or --workspace.",
      remediation: "Pass --project ./App.xcodeproj or --workspace ./App.xcworkspace.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (!options.scheme) {
    throw new AutomationError({
      code: "invalid_request",
      message: "app smoke requires --scheme.",
      remediation: "Pass the Xcode scheme to build.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if ((options.tapId || options.typeId) && !options.bundleId) {
    throw new AutomationError({
      code: "invalid_request",
      message: "app smoke interactions require --bundle-id.",
      remediation: "Pass --bundle-id so the smoke command can search the app-owned accessibility tree.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (options.typeId && options.text === undefined) {
    throw new AutomationError({
      code: "invalid_request",
      message: "app smoke --type-id requires --text.",
      remediation: "Pass the exact text to type into the target control.",
      retrySafe: false,
      exitCode: 5
    });
  }

  const args = options.workspace
    ? ["-workspace", options.workspace]
    : ["-project", options.project!];
  args.push("-scheme", options.scheme);
  if (options.destination) args.push("-destination", options.destination);
  const dir = await prepareArtifactDir(ctx);
  let resultBundlePath: string | undefined;
  if (options.runTests) {
    resultBundlePath = `${dir}/AppSmoke.xcresult`;
  }
  args.push(options.runTests ? "test" : "build");
  if (resultBundlePath) args.push("-resultBundlePath", resultBundlePath);

  await appendEvent(ctx, { event: "app.smoke.start", args });
  const output = await runCommand("/usr/bin/xcodebuild", args, {
    timeoutMs: 120_000
  });
  const logPath = `${dir}/xcodebuild.log`;
  await Bun.write(logPath, `${output.stdout}\n${output.stderr}`);
  const artifact: Artifact = {
    type: "log",
    path: logPath,
    retention: "debug-only",
    description: "xcodebuild output"
  };
  ctx.artifacts.push(artifact);
  if (resultBundlePath) {
    ctx.artifacts.push({
      type: "trace",
      path: resultBundlePath,
      retention: "debug-only",
      description: "xcodebuild XCTest result bundle"
    });
  }
  if (output.exitCode !== 0) {
    const failureArtifacts = [artifact];
    const simulatorScreenshot = isSimulatorDestination(options.destination)
      ? await captureSimulatorScreenshot(ctx, dir, "app-smoke-failure-simulator").catch(() => undefined)
      : undefined;
    if (simulatorScreenshot) failureArtifacts.push(simulatorScreenshot);
    throw new AutomationError({
      code: "verification_failed",
      message: `xcodebuild failed with exit code ${output.exitCode}.`,
      remediation: "Inspect the xcodebuild log artifact and fix build errors.",
      retrySafe: true,
      exitCode: 4,
      artifacts: failureArtifacts
    });
  }
  const smokeArtifacts: Record<string, unknown> = {};
  if (resultBundlePath) smokeArtifacts.testResultBundle = resultBundlePath;
  if (isSimulatorDestination(options.destination)) {
    ctx.strategy = options.runTests ? "xcodebuild-test-xcuitest-simulator" : "xcodebuild-build-simulator";
    const simulator = await collectSimulatorEvidence(ctx, dir, options);
    if (simulator) smokeArtifacts.simulator = simulator;
  }
  if (options.appPath) {
    const open = await runCommand("/usr/bin/open", ["-a", options.appPath], { timeoutMs: 15_000 });
    if (open.exitCode !== 0) {
      ctx.warnings.push({
        code: "app_smoke_launch_failed",
        message: open.stderr.trim() || "Could not launch app after build.",
        remediation: "Pass a valid --app-path or launch the app manually before runtime capture."
      });
    } else {
      await Bun.sleep(1500);
      smokeArtifacts.launchedAppPath = options.appPath;
    }
  }
  if (options.bundleId) {
    try {
      ctx.strategy = isSimulatorDestination(options.destination)
        ? "xcodebuild-simulator-plus-accessibility"
        : "xcodebuild-build-plus-accessibility";
      smokeArtifacts.axSnapshot = await axSnapshot(ctx, {
        bundleId: options.bundleId,
        maxDepth: 5,
        maxChildren: 200
      });
      if (options.typeId) {
        const target = await findAxCenter(ctx, options.bundleId, options.typeId);
        smokeArtifacts.typeTarget = { identifier: options.typeId, point: target };
        await inputClick(target.x, target.y);
        await inputType(options.text ?? "");
      }
      if (options.tapId) {
        const target = await findAxCenter(ctx, options.bundleId, options.tapId);
        smokeArtifacts.tapTarget = { identifier: options.tapId, point: target };
        await inputClick(target.x, target.y);
      }
      smokeArtifacts.screenshot = await screenScreenshot(ctx, { name: "app-smoke-screenshot" });
    } catch (error) {
      if (options.tapId || options.typeId) {
        const failureScreenshot = await screenScreenshot(ctx, { name: "app-smoke-interaction-failure" }).catch(() => undefined);
        throw new AutomationError({
          code: "verification_failed",
          message: `Requested app smoke interaction failed: ${error instanceof Error ? error.message : String(error)}`,
          remediation:
            "Verify the target accessibility identifier exists, the app is frontmost, and Accessibility/Screen Recording permissions are granted.",
          retrySafe: true,
          exitCode: 4,
          ...(failureScreenshot ? { artifacts: [failureScreenshot.screenshot as Artifact] } : {})
        });
      }
      ctx.warnings.push({
        code: "app_smoke_runtime_capture_failed",
        message: error instanceof Error ? error.message : String(error),
        remediation: "Launch the built app and grant Accessibility/Screen Recording before runtime capture."
      });
    }
  } else {
    ctx.warnings.push({
      code: "app_smoke_no_bundle_id",
      message: "Build succeeded; pass --bundle-id to capture runtime AX hierarchy and screenshot.",
      remediation: "Rerun with --bundle-id for full app-owned UI smoke evidence."
    });
  }
  await appendEvent(ctx, { event: "app.smoke.success" });
  return {
    project: options.project,
    workspace: options.workspace,
    scheme: options.scheme,
    destination: options.destination ?? null,
    appPath: options.appPath ?? null,
    buildLog: logPath,
    ...smokeArtifacts
  };
}

async function collectSimulatorEvidence(
  ctx: CommandContext,
  dir: string,
  options: { bundleId?: string; scheme: string }
): Promise<Record<string, unknown> | undefined> {
  const evidence: Record<string, unknown> = {};
  if (options.bundleId) {
    const launch = await runCommand("/usr/bin/xcrun", ["simctl", "launch", "booted", options.bundleId], {
      timeoutMs: 15_000
    });
    evidence.launchExitCode = launch.exitCode;
    if (launch.exitCode !== 0) {
      ctx.warnings.push({
        code: "simulator_launch_failed",
        message: launch.stderr.trim() || launch.stdout.trim() || "Could not launch bundle id on the booted simulator.",
        remediation: "Boot the intended simulator and verify the app is installed before requesting simulator launch evidence."
      });
    }
  }
  const screenshot = await captureSimulatorScreenshot(ctx, dir, "app-smoke-simulator").catch((error) => {
    ctx.warnings.push({
      code: "simulator_screenshot_failed",
      message: error instanceof Error ? error.message : String(error),
      remediation: "Boot the intended simulator before requesting simulator screenshot evidence."
    });
    return undefined;
  });
  if (screenshot) evidence.screenshot = screenshot;

  const logPath = `${dir}/simulator.log`;
  const predicate = options.bundleId
    ? `subsystem == "${options.bundleId}" OR process CONTAINS[c] "${options.scheme}"`
    : `process CONTAINS[c] "${options.scheme}"`;
  const logs = await runCommand("/usr/bin/xcrun", [
    "simctl",
    "spawn",
    "booted",
    "log",
    "show",
    "--style",
    "compact",
    "--last",
    "2m",
    "--predicate",
    predicate
  ], { timeoutMs: 15_000 });
  if (logs.exitCode === 0) {
    await Bun.write(logPath, logs.stdout);
    const artifact: Artifact = {
      type: "log",
      path: logPath,
      retention: "debug-only",
      description: "Booted simulator logs for app smoke"
    };
    ctx.artifacts.push(artifact);
    evidence.logs = artifact;
  } else {
    ctx.warnings.push({
      code: "simulator_logs_failed",
      message: logs.stderr.trim() || "Could not collect booted simulator logs.",
      remediation: "Boot the intended simulator and retry if simulator logs are required."
    });
  }

  return Object.keys(evidence).length > 0 ? evidence : undefined;
}

async function captureSimulatorScreenshot(
  ctx: CommandContext,
  dir: string,
  name: string
): Promise<Artifact> {
  const path = `${dir}/${name}.png`;
  const screenshot = await runCommand("/usr/bin/xcrun", ["simctl", "io", "booted", "screenshot", path], {
    timeoutMs: 15_000
  });
  if (screenshot.exitCode !== 0) {
    throw new AutomationError({
      code: "target_not_found",
      message: screenshot.stderr.trim() || "Could not capture a booted simulator screenshot.",
      remediation: "Boot the intended simulator and retry.",
      retrySafe: true,
      exitCode: 3
    });
  }
  const artifact: Artifact = {
    type: "screenshot",
    path,
    retention: "debug-only",
    description: "Booted simulator screenshot"
  };
  ctx.artifacts.push(artifact);
  return artifact;
}

function isSimulatorDestination(destination?: string): boolean {
  return /simulator/i.test(destination ?? "");
}

async function findAxCenter(
  ctx: CommandContext,
  bundleId: string,
  identifier: string
): Promise<{ x: number; y: number }> {
  const result = await axSearch(ctx, {
    bundleId,
    identifier,
    maxDepth: 8,
    maxChildren: 500,
    limit: 1
  });
  const matches = Array.isArray(result.matches) ? result.matches : [];
  const first = matches[0] as { bounds?: { left: number; top: number; right: number; bottom: number } } | undefined;
  if (!first?.bounds) {
    throw new AutomationError({
      code: "selector_not_found",
      message: `No AX element found for identifier ${identifier}.`,
      remediation: "Verify the app exposes the expected accessibilityIdentifier.",
      retrySafe: true,
      exitCode: 3
    });
  }
  return {
    x: Math.round((first.bounds.left + first.bounds.right) / 2),
    y: Math.round((first.bounds.top + first.bounds.bottom) / 2)
  };
}

function validateBundleId(bundleId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{1,200}$/.test(bundleId) || bundleId.includes("..")) {
    throw new AutomationError({
      code: "invalid_request",
      message: "Bundle identifier is invalid.",
      remediation: "Pass a normal reverse-DNS bundle identifier.",
      retrySafe: false,
      exitCode: 5
    });
  }
}
