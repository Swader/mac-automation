import { AutomationError } from "./errors";
import { evalJson, listTabs } from "./edge";
import { getScreenInfo } from "./screen";
import { existsOnPath, osascript, runCommand } from "./system";

const AX_PROMPT_SWIFT = `
import ApplicationServices
let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
let options = [key: true] as CFDictionary
print(AXIsProcessTrustedWithOptions(options) ? "true" : "false")
`;

export interface DoctorCheck {
  ok: boolean;
  status: "ok" | "missing" | "disabled" | "warning" | "unknown";
  message: string;
  remediation?: string;
  details?: unknown;
}

export async function permissionsStatus(): Promise<Record<string, DoctorCheck>> {
  const checks: Record<string, DoctorCheck> = {};

  checks.edgeInstalled = await checkEdgeInstalled();
  checks.edgeRunning = await checkEdgeRunning();
  checks.edgeTabEnumeration = await checkEdgeTabs();
  checks.edgeJavaScriptAppleEvents = await checkEdgeJs();
  checks.accessibility = await checkAccessibility();
  checks.screenRecording = await checkScreenRecording();
  checks.screencapture = await checkBinary("/usr/sbin/screencapture", "screencapture is available.");
  checks.retinaScale = await checkRetina();
  checks.ocr = await checkSwiftVision();
  checks.xcodebuild = await checkBinary("/usr/bin/xcodebuild", "xcodebuild is available.");
  checks.playwright = (await existsOnPath("playwright"))
    ? { ok: true, status: "ok", message: "Playwright CLI is available." }
    : {
        ok: false,
        status: "missing",
        message: "Playwright CLI was not found on PATH.",
        remediation: "Use the Codex browser plugin or install Playwright if a clean browser lane is needed."
      };
  checks.xcodeBuildMCP = await checkMcpProcess("xcodebuildmcp", "XcodeBuildMCP process appears to be running.");
  checks.playwrightMCP = await checkMcpProcess("@playwright/mcp", "Playwright MCP process appears to be running.");

  return checks;
}

export async function promptPermissions(): Promise<Record<string, unknown>> {
  const ax = await runCommand("swift", ["-e", AX_PROMPT_SWIFT], { timeoutMs: 10_000 });
  await runCommand("/usr/bin/open", [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
  ]);
  await runCommand("/usr/bin/open", [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
  ]);
  return {
    accessibilityPromptAttempted: ax.exitCode === 0,
    accessibilityTrusted: ax.stdout.trim() === "true",
    openedSettingsPanes: ["Accessibility", "Screen Recording"],
    automationPermission:
      "macOS prompts for Microsoft Edge automation when automationctl first sends Apple Events."
  };
}

export function assertDoctorUsable(checks: Record<string, DoctorCheck>): void {
  const blocking = Object.entries(checks).filter(
    ([name, check]) =>
      ["edgeInstalled", "accessibility", "screenRecording"].includes(name) && !check.ok
  );
  if (blocking.length > 0) {
    throw new AutomationError({
      code: "permission_missing_accessibility",
      message: "One or more required macOS permissions or applications are missing.",
      remediation: "Run automationctl permissions prompt, grant permissions, then rerun doctor.",
      retrySafe: true,
      exitCode: 2,
      details: Object.fromEntries(blocking)
    });
  }
}

async function checkEdgeInstalled(): Promise<DoctorCheck> {
  const output = await runCommand("osascript", ["-e", 'id of application "Microsoft Edge"'], {
    timeoutMs: 5_000
  });
  if (output.exitCode === 0 && output.stdout.trim() === "com.microsoft.edgemac") {
    return { ok: true, status: "ok", message: "Microsoft Edge is installed and scriptable." };
  }
  return {
    ok: false,
    status: "missing",
    message: "Microsoft Edge is not installed or is not scriptable.",
    remediation: "Install Microsoft Edge and run it once."
  };
}

async function checkEdgeRunning(): Promise<DoctorCheck> {
  const output = await runCommand("osascript", [
    "-e",
    'tell application "System Events" to exists process "Microsoft Edge"'
  ]);
  return output.stdout.trim() === "true"
    ? { ok: true, status: "ok", message: "Microsoft Edge is running." }
    : {
        ok: false,
        status: "warning",
        message: "Microsoft Edge is not running.",
        remediation: "Open Edge before current-profile workflows, or use edge open."
      };
}

async function checkEdgeTabs(): Promise<DoctorCheck> {
  try {
    const tabs = await listTabs();
    return {
      ok: true,
      status: "ok",
      message: `Edge tab enumeration succeeded (${tabs.length} tabs visible to Apple Events).`
    };
  } catch (error) {
    return {
      ok: false,
      status: "disabled",
      message: error instanceof Error ? error.message : "Edge tab enumeration failed.",
      remediation: "Grant Automation permission for the current terminal/Codex app to control Edge."
    };
  }
}

async function checkEdgeJs(): Promise<DoctorCheck> {
  try {
    const result = await evalJson<{ ok: true }>(
      'JSON.stringify({ ok: true, title: document.title })',
      { timeoutMs: 5_000 }
    );
    return result.ok
      ? { ok: true, status: "ok", message: "Edge JavaScript from Apple Events is enabled." }
      : {
          ok: false,
          status: "disabled",
          message: "Edge JavaScript from Apple Events returned an unexpected result.",
          remediation: "Enable JavaScript from Apple Events in Edge."
        };
  } catch (error) {
    return {
      ok: false,
      status: "disabled",
      message: error instanceof Error ? error.message : "Edge JavaScript from Apple Events is disabled.",
      remediation: "Enable JavaScript from Apple Events in Edge when DOM extraction is required."
    };
  }
}

async function checkAccessibility(): Promise<DoctorCheck> {
  const output = await runCommand("osascript", [
    "-e",
    'tell application "System Events" to UI elements enabled'
  ]);
  if (output.exitCode === 0 && output.stdout.trim() === "true") {
    return { ok: true, status: "ok", message: "Accessibility UI scripting is enabled." };
  }
  return {
    ok: false,
    status: "missing",
    message: "Accessibility UI scripting is not enabled for this process.",
    remediation:
      "Grant Accessibility permission to the terminal/Codex app in System Settings > Privacy & Security > Accessibility."
  };
}

async function checkScreenRecording(): Promise<DoctorCheck> {
  const tmp = `/tmp/automationhub-screen-${process.pid}.png`;
  const output = await runCommand("/usr/sbin/screencapture", ["-x", "-t", "png", tmp], {
    timeoutMs: 10_000
  });
  await runCommand("/bin/rm", ["-f", tmp]);
  if (output.exitCode === 0) {
    return { ok: true, status: "ok", message: "screencapture succeeded." };
  }
  return {
    ok: false,
    status: "missing",
    message: output.stderr.trim() || "screencapture failed.",
    remediation:
      "Grant Screen Recording permission to the terminal/Codex app in System Settings > Privacy & Security > Screen Recording."
  };
}

async function checkRetina(): Promise<DoctorCheck> {
  try {
    const screens = await getScreenInfo();
    return {
      ok: true,
      status: "ok",
      message: "Screen geometry and scale were read with AppKit.",
      details: screens.map((screen) => ({
        index: screen.index,
        scale: screen.scale,
        frame: screen.frame,
        localizedName: screen.localizedName
      }))
    };
  } catch (error) {
    return {
      ok: false,
      status: "warning",
      message: error instanceof Error ? error.message : "Could not inspect Retina scale.",
      remediation: "Window screenshot coordinates may be degraded until AppKit screen info works."
    };
  }
}

async function checkSwiftVision(): Promise<DoctorCheck> {
  const output = await runCommand("swift", ["-e", "import Vision\nprint(\"ok\")"], {
    timeoutMs: 10_000
  });
  return output.exitCode === 0
    ? { ok: true, status: "ok", message: "macOS Vision OCR is available." }
    : {
        ok: false,
        status: "missing",
        message: "macOS Vision OCR could not be loaded.",
        remediation: "DOM and Accessibility extraction will still be attempted first."
      };
}

async function checkBinary(path: string, okMessage: string): Promise<DoctorCheck> {
  const output = await runCommand("/bin/test", ["-x", path]);
  return output.exitCode === 0
    ? { ok: true, status: "ok", message: okMessage }
    : {
        ok: false,
        status: "missing",
        message: `${path} is not executable.`,
        remediation: "Install Xcode command line tools or verify the macOS system path."
      };
}

async function checkMcpProcess(pattern: string, okMessage: string): Promise<DoctorCheck> {
  const output = await runCommand("/bin/ps", ["axo", "command"], { timeoutMs: 5_000 });
  if (output.exitCode === 0 && output.stdout.includes(pattern)) {
    return { ok: true, status: "ok", message: okMessage };
  }
  return {
    ok: false,
    status: "unknown",
    message: `${pattern} was not found in the local process list.`,
    remediation:
      "Standalone automationctl can only infer MCP availability from local processes; Codex tool context remains the authority."
  };
}
