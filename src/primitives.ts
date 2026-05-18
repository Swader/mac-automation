import { AutomationError } from "./errors";
import { appendEvent, prepareArtifactDir, writeJsonArtifact } from "./artifacts";
import { captureScreenshot, getScreenInfo } from "./screen";
import { filterTabs, listTabs } from "./edge";
import { redactText } from "./redaction";
import { osascript, runCommand } from "./system";
import type { Bounds, CommandContext, TabSelector } from "./types";

const US = "\x1f";
const RS = "\x1e";

const APPS_LIST_SCRIPT = `
set us to ASCII character 31
set rs to ASCII character 30
set outputRows to {}
tell application "System Events"
  repeat with proc in application processes
    set procName to ""
    set procBundle to ""
    set procFront to false
    set procVisible to false
    set procPid to ""
    try
      set procName to name of proc as text
      set procBundle to bundle identifier of proc as text
      set procFront to frontmost of proc as boolean
      set procVisible to visible of proc as boolean
      set procPid to unix id of proc as text
      set end of outputRows to procName & us & procBundle & us & (procFront as text) & us & (procVisible as text) & us & procPid
    end try
  end repeat
end tell
set oldDelims to AppleScript's text item delimiters
set AppleScript's text item delimiters to rs
set output to outputRows as text
set AppleScript's text item delimiters to oldDelims
return output
`;

const APPS_LIST_SWIFT = `
import AppKit
import Foundation
let apps = NSWorkspace.shared.runningApplications.map { app in
  [
    "name": app.localizedName ?? "",
    "bundleId": app.bundleIdentifier ?? "",
    "pid": app.processIdentifier,
    "active": app.isActive,
    "hidden": app.isHidden,
    "terminated": app.isTerminated
  ] as [String : Any]
}
let data = try JSONSerialization.data(withJSONObject: apps, options: [])
print(String(data: data, encoding: .utf8)!)
`;

const WINDOWS_LIST_SCRIPT = `
on run argv
  set targetBundle to item 1 of argv
  set useActive to item 2 of argv
  set us to ASCII character 31
  set rs to ASCII character 30
  set outputRows to {}
  tell application "System Events"
    if useActive is "true" then
      set procs to application processes whose frontmost is true
    else if targetBundle is "" then
      set procs to application processes whose visible is true
    else
      set procs to application processes whose bundle identifier is targetBundle
    end if
    repeat with proc in procs
      set procName to name of proc as text
      set procBundle to ""
      set procPid to ""
      try
        set procBundle to bundle identifier of proc as text
        set procPid to unix id of proc as text
      end try
      repeat with wi from 1 to count of windows of proc
        set w to window wi of proc
        set wName to ""
        set wRole to ""
        set wSubrole to ""
        set wPosition to ""
        set wSize to ""
        try
          set wName to name of w as text
          set wRole to role of w as text
          set wSubrole to subrole of w as text
          set wPosition to position of w as text
          set wSize to size of w as text
        end try
        set end of outputRows to procName & us & procBundle & us & procPid & us & (wi as text) & us & wName & us & wRole & us & wSubrole & us & wPosition & us & wSize
      end repeat
    end repeat
  end tell
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to rs
  set output to outputRows as text
  set AppleScript's text item delimiters to oldDelims
  return output
end run
`;

const AX_SNAPSHOT_SWIFT = `
import AppKit
import ApplicationServices
import Foundation

func stringAttr(_ el: AXUIElement, _ attr: String) -> String? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success, let raw = value else { return nil }
  if let text = raw as? String { return text }
  if CFGetTypeID(raw) == CFBooleanGetTypeID() { return CFBooleanGetValue((raw as! CFBoolean)) ? "true" : "false" }
  if let number = raw as? NSNumber { return number.stringValue }
  return nil
}

func pointAttr(_ el: AXUIElement, _ attr: String) -> [String: Double]? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success, let raw = value else { return nil }
  let axValue = raw as! AXValue
  var point = CGPoint.zero
  guard AXValueGetValue(axValue, .cgPoint, &point) else { return nil }
  return ["x": point.x, "y": point.y]
}

func sizeAttr(_ el: AXUIElement, _ attr: String) -> [String: Double]? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success, let raw = value else { return nil }
  let axValue = raw as! AXValue
  var size = CGSize.zero
  guard AXValueGetValue(axValue, .cgSize, &size) else { return nil }
  return ["width": size.width, "height": size.height]
}

func childElements(_ el: AXUIElement) -> [AXUIElement] {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &value) == .success else { return [] }
  return (value as? [AXUIElement]) ?? []
}

func windowElements(_ el: AXUIElement) -> [AXUIElement] {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, kAXWindowsAttribute as CFString, &value) == .success else { return [] }
  return (value as? [AXUIElement]) ?? []
}

func node(_ el: AXUIElement, depth: Int, maxDepth: Int, maxChildren: Int) -> [String: Any] {
  var out: [String: Any] = [:]
  if let role = stringAttr(el, kAXRoleAttribute) { out["role"] = role }
  if let title = stringAttr(el, kAXTitleAttribute), !title.isEmpty { out["title"] = title }
  if let value = stringAttr(el, kAXValueAttribute), !value.isEmpty { out["value"] = value }
  if let desc = stringAttr(el, kAXDescriptionAttribute), !desc.isEmpty { out["description"] = desc }
  if let id = stringAttr(el, kAXIdentifierAttribute), !id.isEmpty { out["identifier"] = id }
  if let pos = pointAttr(el, kAXPositionAttribute), let size = sizeAttr(el, kAXSizeAttribute) {
    out["bounds"] = ["x": pos["x"]!, "y": pos["y"]!, "width": size["width"]!, "height": size["height"]!]
  }
  if depth < maxDepth {
    let kids = childElements(el).prefix(maxChildren).map { node($0, depth: depth + 1, maxDepth: maxDepth, maxChildren: maxChildren) }
    if !kids.isEmpty { out["children"] = kids }
  }
  return out
}

let mode = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "active"
let target = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : ""
let maxDepth = CommandLine.arguments.count > 3 ? (Int(CommandLine.arguments[3]) ?? 3) : 3
let maxChildren = CommandLine.arguments.count > 4 ? (Int(CommandLine.arguments[4]) ?? 80) : 80

let app: NSRunningApplication?
if mode == "bundle" {
  app = NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == target }
} else {
  app = NSWorkspace.shared.frontmostApplication
}

guard let running = app else {
  print("{\\"ok\\":false,\\"error\\":\\"target_not_found\\"}")
  exit(3)
}

let axApp = AXUIElementCreateApplication(running.processIdentifier)
var roots: [AXUIElement] = []
if mode == "active" {
  var focused: CFTypeRef?
  if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focused) == .success, let focusedWindow = focused {
    roots = [focusedWindow as! AXUIElement]
  }
}
if roots.isEmpty {
  let windows = windowElements(axApp)
  roots = windows.isEmpty ? [axApp] : windows
}
let payload: [String: Any] = [
  "ok": true,
  "pid": running.processIdentifier,
  "bundleId": running.bundleIdentifier ?? "",
  "appName": running.localizedName ?? "",
  "maxDepth": maxDepth,
  "windows": roots.prefix(maxChildren).map { node($0, depth: 0, maxDepth: maxDepth, maxChildren: maxChildren) }
]
let data = try JSONSerialization.data(withJSONObject: payload, options: [])
print(String(data: data, encoding: .utf8)!)
`;

const CLICK_SWIFT = `
import CoreGraphics
import Foundation
let x = Double(CommandLine.arguments[1])!
let y = Double(CommandLine.arguments[2])!
let point = CGPoint(x: x, y: y)
let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)
let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
down?.post(tap: .cghidEventTap)
usleep(50_000)
up?.post(tap: .cghidEventTap)
print("{\\"ok\\":true}")
`;

export async function appsList(): Promise<Record<string, unknown>> {
  const output = await runCommand("swift", ["-e", APPS_LIST_SWIFT], { timeoutMs: 10_000 });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "apple_events_failed",
      message: output.stderr.trim() || "Could not list running applications.",
      remediation: "Run from a normal macOS GUI session.",
      retrySafe: true,
      exitCode: 1
    });
  }
  return { apps: JSON.parse(output.stdout) };
}

export async function windowsList(options: {
  bundleId?: string;
  active?: boolean;
}): Promise<Record<string, unknown>> {
  if (options.bundleId) validateBundleId(options.bundleId);
  const raw = await osascript(WINDOWS_LIST_SCRIPT, [
    options.bundleId ?? "",
    options.active ? "true" : "false"
  ]);
  const windows = raw
    .split(RS)
    .filter(Boolean)
    .map((row) => {
      const [appName, bundleId, pid, index, title, role, subrole, position, size] = row.split(US);
      return { appName, bundleId, pid: Number(pid), index: Number(index), title, role, subrole, position, size };
    });
  return { windows };
}

export async function axSnapshot(
  ctx: CommandContext,
  options: {
    bundleId?: string;
    active?: boolean;
    maxDepth?: number;
    maxChildren?: number;
    persist?: boolean;
    redacted?: boolean;
  }
): Promise<Record<string, unknown>> {
  if (options.bundleId) validateBundleId(options.bundleId);
  const mode = options.bundleId ? "bundle" : "active";
  const output = await runCommand("swift", [
    "-e",
    AX_SNAPSHOT_SWIFT,
    mode,
    options.bundleId ?? "",
    String(options.maxDepth ?? 3),
    String(options.maxChildren ?? 80)
  ], { timeoutMs: 30_000 });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: output.exitCode === 3 ? "target_not_found" : "permission_missing_accessibility",
      message: output.stderr.trim() || output.stdout.trim() || "AX snapshot failed.",
      remediation: "Grant Accessibility permission and verify the target app is running.",
      retrySafe: true,
      exitCode: output.exitCode === 3 ? 3 : 2
    });
  }
  const snapshot = JSON.parse(output.stdout) as Record<string, unknown>;
  const outputSnapshot = options.redacted ? redactAxSnapshot(snapshot) : snapshot;
  if (options.persist ?? true) {
    const dir = await prepareArtifactDir(ctx);
    await writeJsonArtifact(ctx, `${dir}/ax-snapshot.json`, outputSnapshot, "Accessibility snapshot");
  }
  return outputSnapshot as Record<string, unknown>;
}

export async function screenScreenshot(
  ctx: CommandContext,
  options: { name?: string; fullScreen?: boolean }
): Promise<Record<string, unknown>> {
  const bounds = options.fullScreen ? undefined : await activeWindowBounds(ctx).catch((error) => {
    throw new AutomationError({
      code: "permission_missing_accessibility",
      message: error instanceof Error ? error.message : String(error),
      remediation:
        "Could not determine active-window bounds. Grant Accessibility or pass --full-screen intentionally.",
      retrySafe: true,
      exitCode: 2
    });
  });
  if (!options.fullScreen && !bounds) {
    throw new AutomationError({
      code: "permission_missing_accessibility",
      message: "Could not determine active-window bounds for a scoped screenshot.",
      remediation: "Grant Accessibility permission or pass --full-screen intentionally.",
      retrySafe: true,
      exitCode: 2
    });
  }
  const artifact = await captureScreenshot(ctx, {
    name: options.name ?? "screenshot",
    ...(bounds ? { bounds } : {}),
    retention: ctx.options.keepArtifacts ? "kept" : "debug-only"
  });
  return { screenshot: artifact };
}

export async function axSearch(
  ctx: CommandContext,
  options: {
    bundleId?: string;
    active?: boolean;
    role?: string;
    labelContains?: string;
    valueContains?: string;
    descriptionContains?: string;
    identifier?: string;
    maxDepth?: number;
    maxChildren?: number;
    limit?: number;
    persist?: boolean;
  }
): Promise<Record<string, unknown>> {
  const snapshotOptions: Parameters<typeof axSnapshot>[1] = {
    maxDepth: options.maxDepth ?? 6,
    maxChildren: options.maxChildren ?? 200,
    persist: options.persist ?? false,
    redacted: true
  };
  if (options.bundleId) snapshotOptions.bundleId = options.bundleId;
  if (options.active !== undefined) snapshotOptions.active = options.active;
  const snapshot = await axSnapshot(ctx, snapshotOptions);
  const screens = await getScreenInfo().catch(() => []);
  const scale = screens[0]?.scale ?? 1;
  const matches = searchAxSnapshot(snapshot, { ...options, scale });
  return { count: matches.length, matches };
}

export function searchAxSnapshot(
  snapshot: unknown,
  options: {
    role?: string;
    labelContains?: string;
    valueContains?: string;
    descriptionContains?: string;
    identifier?: string;
    limit?: number;
    scale?: number;
  }
): Array<Record<string, unknown>> {
  const matches: Array<Record<string, unknown>> = [];
  const visit = (node: unknown): void => {
    if (matches.length >= (options.limit ?? 25)) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (matchesAxSearch(record, options)) {
      const bounds = normalizeBounds(record.bounds);
      matches.push({
        role: record.role,
        title: record.title,
        value: record.value,
        description: record.description,
        identifier: record.identifier,
        bounds,
        pixelBounds: bounds
          ? {
              x: Math.round(bounds.left * (options.scale ?? 1)),
              y: Math.round(bounds.top * (options.scale ?? 1)),
              width: Math.round((bounds.right - bounds.left) * (options.scale ?? 1)),
              height: Math.round((bounds.bottom - bounds.top) * (options.scale ?? 1))
            }
          : null
      });
    }
    visit(record.children);
    visit(record.windows);
  };
  visit(snapshot);
  return matches;
}

export async function inputClick(x: number, y: number): Promise<Record<string, unknown>> {
  validateCoordinate(x, "x");
  validateCoordinate(y, "y");
  const output = await runCommand("swift", ["-e", CLICK_SWIFT, String(x), String(y)], {
    timeoutMs: 5_000
  });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "permission_missing_accessibility",
      message: output.stderr.trim() || "Mouse click injection failed.",
      remediation: "Grant Accessibility permission to the terminal/Codex app.",
      retrySafe: true,
      exitCode: 2
    });
  }
  return { clicked: { x, y } };
}

export async function inputType(text: string): Promise<Record<string, unknown>> {
  if (!text) {
    throw new AutomationError({
      code: "invalid_request",
      message: "input type requires --text.",
      remediation: "Pass explicit text to type.",
      retrySafe: false,
      exitCode: 5
    });
  }
  await osascript(
    'on run argv\n tell application "System Events" to keystroke (item 1 of argv)\n return "ok"\nend run',
    [text],
    10_000
  );
  return { typedCharacters: text.length };
}

export async function inputHotkey(keys: string): Promise<Record<string, unknown>> {
  const parts = keys.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
  const key = parts.at(-1);
  if (!key) {
    throw new AutomationError({
      code: "invalid_request",
      message: "input hotkey requires --keys such as command+shift+4.",
      remediation: "Pass --keys with modifiers joined by '+'.",
      retrySafe: false,
      exitCode: 5
    });
  }
  const modifiers = parts.slice(0, -1).map((part) => {
    if (part === "cmd") return "command down";
    if (part === "command") return "command down";
    if (part === "shift") return "shift down";
    if (part === "option" || part === "alt") return "option down";
    if (part === "control" || part === "ctrl") return "control down";
    throw new AutomationError({
      code: "invalid_request",
      message: `Unsupported hotkey modifier: ${part}.`,
      remediation: "Use command, shift, option, or control.",
      retrySafe: false,
      exitCode: 5
    });
  });
  const usingClause = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
  const script = `tell application "System Events" to keystroke ${JSON.stringify(key)}${usingClause}`;
  await osascript(script, [], 5_000);
  return { hotkey: keys };
}

export async function waitUntil(
  selector: TabSelector,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const matches = filterTabs(await listTabs(), selector);
    if (matches.length > 0) return { matched: true, elapsedMs: Date.now() - started };
    await Bun.sleep(250);
  }
  throw new AutomationError({
    code: "verification_failed",
    message: "Timed out waiting for the requested condition.",
    remediation: "Check the selector or increase --timeout-ms.",
    retrySafe: true,
    exitCode: 4,
    details: { selector, timeoutMs }
  });
}

export function validateBundleId(bundleId: string): void {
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

function validateCoordinate(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 100_000) {
    throw new AutomationError({
      code: "invalid_request",
      message: `${name} coordinate is invalid.`,
      remediation: "Pass finite screen point coordinates.",
      retrySafe: false,
      exitCode: 5
    });
  }
}

async function activeWindowBounds(ctx: CommandContext): Promise<Bounds | undefined> {
  const snapshot = await axSnapshot(ctx, {
    active: true,
    maxDepth: 0,
    maxChildren: 5,
    persist: false,
    redacted: true
  });
  const windows = Array.isArray(snapshot.windows) ? snapshot.windows : [];
  const first = windows.find((item) => item && typeof item === "object") as Record<string, unknown> | undefined;
  if (!first) return undefined;
  return normalizeBounds(first.bounds);
}

function normalizeBounds(value: unknown): Bounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const x = Number(record.x);
  const y = Number(record.y);
  const width = Number(record.width);
  const height = Number(record.height);
  if (![x, y, width, height].every(Number.isFinite)) return undefined;
  if (width <= 0 || height <= 0) return undefined;
  return { left: x, top: y, right: x + width, bottom: y + height };
}

function matchesAxSearch(
  record: Record<string, unknown>,
  options: Parameters<typeof axSearch>[1]
): boolean {
  const role = asText(record.role);
  const title = asText(record.title);
  const value = asText(record.value);
  const description = asText(record.description);
  const identifier = asText(record.identifier);
  if (options.role && role !== options.role) return false;
  if (options.identifier && identifier !== options.identifier) return false;
  if (options.labelContains && !title.toLowerCase().includes(options.labelContains.toLowerCase())) return false;
  if (options.valueContains && !value.toLowerCase().includes(options.valueContains.toLowerCase())) return false;
  if (
    options.descriptionContains &&
    !description.toLowerCase().includes(options.descriptionContains.toLowerCase())
  ) {
    return false;
  }
  return !!(options.role || options.identifier || options.labelContains || options.valueContains || options.descriptionContains);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function redactAxSnapshot(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactAxSnapshot);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      ["title", "value", "description"].includes(key) ? redactAxSnapshot(item) : redactAxSnapshot(item)
    ])
  );
}
