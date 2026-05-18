import { AutomationError } from "./errors";
import { prepareArtifactDir } from "./artifacts";
import { runCommand } from "./system";
import type { Artifact, Bounds, CommandContext, PixelRegion } from "./types";

const SCREEN_INFO_SWIFT = `
import AppKit
import CoreGraphics
import Foundation
let screens = NSScreen.screens.enumerated().map { index, screen in
  let displayId = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
  let cgBounds = displayId == 0 ? CGRect.zero : CGDisplayBounds(CGDirectDisplayID(displayId))
  return [
    "index": Int(index),
    "frame": [
      "x": Double(screen.frame.origin.x),
      "y": Double(screen.frame.origin.y),
      "width": Double(screen.frame.size.width),
      "height": Double(screen.frame.size.height)
    ],
    "cgBounds": [
      "x": Double(cgBounds.origin.x),
      "y": Double(cgBounds.origin.y),
      "width": Double(cgBounds.size.width),
      "height": Double(cgBounds.size.height)
    ],
    "scale": Double(screen.backingScaleFactor),
    "localizedName": String(screen.localizedName)
  ] as [String : Any]
}
let data = try! JSONSerialization.data(withJSONObject: screens, options: [])
print(String(data: data, encoding: .utf8)!)
`;

const OCR_SWIFT = `
import Foundation
import Vision

let path = CommandLine.arguments[1]
let url = URL(fileURLWithPath: path)
let request = VNRecognizeTextRequest()
request.recognitionLevel = .fast
request.usesLanguageCorrection = true
let handler = VNImageRequestHandler(url: url)
try handler.perform([request])
let observations = (request.results ?? []).compactMap { observation -> [String: Any]? in
  guard let candidate = observation.topCandidates(1).first else { return nil }
  return [
    "text": candidate.string,
    "confidence": candidate.confidence,
    "bounds": [
      "x": observation.boundingBox.origin.x,
      "y": observation.boundingBox.origin.y,
      "width": observation.boundingBox.size.width,
      "height": observation.boundingBox.size.height
    ]
  ]
}
let data = try JSONSerialization.data(withJSONObject: observations, options: [])
print(String(data: data, encoding: .utf8)!)
`;

export interface ScreenInfo {
  index: number;
  frame: { x: number; y: number; width: number; height: number };
  cgBounds?: { x: number; y: number; width: number; height: number };
  scale: number;
  localizedName: string;
}

export async function getScreenInfo(): Promise<ScreenInfo[]> {
  const output = await runCommand("swift", ["-e", SCREEN_INFO_SWIFT], { timeoutMs: 10_000 });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "screen_info_failed",
      message: output.stderr.trim() || "Failed to inspect screen geometry.",
      remediation: "Ensure Swift/AppKit are available in this macOS user session.",
      retrySafe: true,
      exitCode: 1
    });
  }
  return JSON.parse(output.stdout) as ScreenInfo[];
}

export function boundsToPixelRegion(
  bounds: Bounds,
  scale: number,
  pointOrigin: { x: number; y: number } = { x: 0, y: 0 },
  pixelOrigin: { x: number; y: number } = { x: 0, y: 0 }
): PixelRegion {
  return {
    x: Math.round(pixelOrigin.x + (bounds.left - pointOrigin.x) * scale),
    y: Math.round(pixelOrigin.y + (bounds.top - pointOrigin.y) * scale),
    width: Math.max(1, Math.round((bounds.right - bounds.left) * scale)),
    height: Math.max(1, Math.round((bounds.bottom - bounds.top) * scale))
  };
}

export async function captureScreenshot(
  ctx: CommandContext,
  options: { name: string; bounds?: Bounds; retention?: Artifact["retention"] }
): Promise<Artifact> {
  const dir = await prepareArtifactDir(ctx);
  const path = `${dir}/${options.name.replace(/[^a-z0-9_.-]+/gi, "-")}.png`;
  const args = ["-x", "-t", "png"];
  if (options.bounds) {
    const screens = await getScreenInfo();
    const screen = screenContainingBounds(options.bounds, screens);
    const pointOrigin = { x: screen.frame.x, y: screen.frame.y };
    const pixelOrigin = {
      x: screen.cgBounds?.x ?? screen.frame.x * screen.scale,
      y: screen.cgBounds?.y ?? screen.frame.y * screen.scale
    };
    const region = boundsToPixelRegion(options.bounds, screen.scale, pointOrigin, pixelOrigin);
    args.push("-R", `${region.x},${region.y},${region.width},${region.height}`);
  }
  args.push(path);

  const output = await runCommand("/usr/sbin/screencapture", args, { timeoutMs: 10_000 });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "permission_missing_screen_recording",
      message: output.stderr.trim() || "Screenshot capture failed.",
      remediation:
        "Grant Screen Recording permission to the terminal/Codex app in System Settings > Privacy & Security > Screen Recording.",
      retrySafe: true,
      exitCode: 2
    });
  }

  const artifact: Artifact = {
    type: "screenshot",
    path,
    retention: options.retention ?? "debug-only",
    description: options.bounds ? "Scoped window screenshot" : "Screenshot"
  };
  ctx.artifacts.push(artifact);
  return artifact;
}

function screenContainingBounds(bounds: Bounds, screens: ScreenInfo[]): ScreenInfo {
  if (screens.length === 0) {
    return { index: 0, frame: { x: 0, y: 0, width: 1, height: 1 }, scale: 1, localizedName: "unknown" };
  }
  const center = {
    x: (bounds.left + bounds.right) / 2,
    y: (bounds.top + bounds.bottom) / 2
  };
  const containing = screens.find((screen) =>
    center.x >= screen.frame.x &&
    center.x <= screen.frame.x + screen.frame.width &&
    center.y >= screen.frame.y &&
    center.y <= screen.frame.y + screen.frame.height
  );
  if (containing) return containing;
  return screens
    .map((screen) => {
      const screenCenter = {
        x: screen.frame.x + screen.frame.width / 2,
        y: screen.frame.y + screen.frame.height / 2
      };
      return {
        screen,
        distance: Math.hypot(center.x - screenCenter.x, center.y - screenCenter.y)
      };
    })
    .sort((a, b) => a.distance - b.distance)[0]!.screen;
}

export async function ocrImage(path: string): Promise<Array<{ text: string; confidence: number }>> {
  const output = await runCommand("swift", ["-e", OCR_SWIFT, path], { timeoutMs: 20_000 });
  if (output.exitCode !== 0) {
    throw new AutomationError({
      code: "ocr_unavailable",
      message: output.stderr.trim() || "macOS Vision OCR failed.",
      remediation: "Use DOM or Accessibility extraction, or inspect the screenshot artifact manually.",
      retrySafe: true,
      exitCode: 1
    });
  }
  return JSON.parse(output.stdout) as Array<{ text: string; confidence: number }>;
}
