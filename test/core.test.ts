import { describe, expect, test } from "bun:test";
import { parseArgv, globalOptions } from "../src/args";
import { boundsToPixelRegion } from "../src/screen";
import { parseTabRows, urlMatchesDomain } from "../src/edge";
import { evalJs } from "../src/edge";
import { normalizeNotificationItems } from "../src/linkedin";
import { redactText, sha256 } from "../src/redaction";
import { installLaunchdWorkflow, validateWorkflowFile, validateWorkflowName } from "../src/workflows";
import { makeSuccess } from "../src/artifacts";
import { searchAxSnapshot } from "../src/primitives";
import { appSmoke } from "../src/app";
import type { CommandContext } from "../src/types";

const US = "\x1f";
const RS = "\x1e";

describe("argument parsing", () => {
  test("parses global booleans and values", () => {
    const parsed = parseArgv([
      "linkedin",
      "post",
      "--text",
      "hello",
      "--dry-run",
      "--artifact-dir=/tmp/a"
    ]);
    expect(parsed.tokens).toEqual(["linkedin", "post"]);
    expect(parsed.flags.get("text")).toBe("hello");
    expect(globalOptions(parsed.flags)).toMatchObject({
      dryRun: true,
      artifactDir: "/tmp/a"
    });
  });

  test("parses dry-run close and private detail flags", () => {
    const parsed = parseArgv(["linkedin", "post", "--dry-run", "--close-after-dry-run", "--include-private-details"]);
    expect(globalOptions(parsed.flags)).toMatchObject({
      dryRun: true,
      closeAfterDryRun: true,
      includePrivateDetails: true
    });
  });
});

describe("Edge tab parsing", () => {
  test("parses AppleScript-delimited tab rows", () => {
    const raw = [
      ["1", "2", "true", "Notifications", "https://www.linkedin.com/notifications/", "10", "20", "110", "220"].join(US),
      ["1", "3", "false", "Mail", "https://mail.example.test/inbox", "10", "20", "110", "220"].join(US)
    ].join(RS);
    expect(parseTabRows(raw)).toEqual([
      {
        windowIndex: 1,
        tabIndex: 2,
        active: true,
        title: "Notifications",
        url: "https://www.linkedin.com/notifications/",
        bounds: { left: 10, top: 20, right: 110, bottom: 220 }
      },
      {
        windowIndex: 1,
        tabIndex: 3,
        active: false,
        title: "Mail",
        url: "https://mail.example.test/inbox",
        bounds: { left: 10, top: 20, right: 110, bottom: 220 }
      }
    ]);
  });

  test("matches subdomains without matching suffix attacks", () => {
    expect(urlMatchesDomain("https://www.linkedin.com/feed/", "linkedin.com")).toBe(true);
    expect(urlMatchesDomain("https://evil-linkedin.com/", "linkedin.com")).toBe(false);
  });
});

describe("coordinate conversion", () => {
  test("converts point bounds to pixel region", () => {
    expect(boundsToPixelRegion({ left: 10, top: 20, right: 110, bottom: 220 }, 2)).toEqual({
      x: 20,
      y: 40,
      width: 200,
      height: 400
    });
  });

  test("converts display-local points with pixel origin and scale", () => {
    expect(
      boundsToPixelRegion(
        { left: -120, top: 40, right: -20, bottom: 140 },
        2,
        { x: -500, y: 0 },
        { x: -1000, y: 0 }
      )
    ).toEqual({
      x: -240,
      y: 80,
      width: 200,
      height: 200
    });
  });
});

describe("redaction", () => {
  test("redacts emails and bearer tokens", () => {
    const text = `email ${["person", "example.com"].join("@")} token ${["Bearer", "abc.def.ghi"].join(" ")}`;
    expect(redactText(text)).toBe("email [redacted] token [redacted]");
  });

  test("hashes exact text", () => {
    expect(sha256("hello")).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});

describe("LinkedIn notifications", () => {
  test("normalizes and redacts actor by default", () => {
    const items = normalizeNotificationItems(
      [
        {
          text: "Jane Example reacted to your post 1h",
          isUnread: true,
          href: "https://www.linkedin.com/feed/update/1"
        }
      ],
      false
    );
    expect(items[0]).toMatchObject({
      actor: "Name redacted unless requested",
      kind: "reaction",
      age: "1h",
      isUnread: true,
      url: null
    });
    expect(items[0]?.summary).not.toContain("Jane Example");
  });
});

describe("workflow validation", () => {
  test("rejects hidden or traversal-like workflow names", () => {
    expect(() => validateWorkflowName(".hidden")).toThrow();
    expect(() => validateWorkflowName("../x")).toThrow();
    expect(() => validateWorkflowName("notification-check")).not.toThrow();
  });

  test("validates simple workflow YAML", async () => {
    const path = `/tmp/automationhub-workflow-${Date.now()}.yaml`;
    await Bun.write(path, "name: notification-check\ncommand: linkedin.notifications\n");
    await expect(validateWorkflowFile(path)).resolves.toMatchObject({
      valid: true,
      supported: true
    });
  });

  test("launchd install dry-run does not emit artifacts or load state", async () => {
    const ctx = testCtx("workflow.install-launchd.notification-check", { dryRun: true });
    await expect(installLaunchdWorkflow(ctx, "notification-check", 60)).resolves.toMatchObject({
      workflow: "notification-check",
      dryRun: true,
      loaded: false
    });
    expect(ctx.artifacts).toHaveLength(0);
  });
});

describe("result envelope", () => {
  test("payload cannot overwrite reserved envelope fields", () => {
    const ctx: CommandContext = {
      command: "edge.js",
      startedAt: "2026-05-18T00:00:00.000Z",
      source: "edge-current-profile",
      strategy: "apple-events-js",
      artifacts: [],
      warnings: [],
      options: {
        json: true,
        verbose: false,
        dryRun: false,
        requireConfirmation: false,
        confirmPublicWrite: false,
        keepArtifacts: false,
        logContent: false,
        includePrivateDetails: false,
        closeAfterDryRun: false
      }
    };
    const result = makeSuccess(ctx, { ok: false, command: "bad", result: { value: 2 } });
    expect(result.ok).toBe(true);
    expect(result.command).toBe("edge.js");
    expect((result as unknown as { result: { value: number } }).result.value).toBe(2);
  });
});

describe("AX fixture search", () => {
  test("finds tap target by accessibility identifier with point and pixel bounds", async () => {
    const fixture = await Bun.file("test/fixtures/ax-sample.json").json();
    const matches = searchAxSnapshot(fixture, {
      identifier: "sample.saveButton",
      limit: 1,
      scale: 2
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      role: "AXButton",
      title: "Save",
      pixelBounds: { x: 60, y: 200, width: 180, height: 64 }
    });
  });
});

describe("safety gates", () => {
  test("generic user Edge JS cannot opt into mutation mode", async () => {
    await expect(
      evalJs("document.body.click()", {
        userSupplied: true,
        allowMutate: true,
        policySource: "document.body.click()"
      })
    ).rejects.toThrow(/mutation mode/i);
  });

  test("app smoke interactions require an app-owned bundle id", async () => {
    await expect(
      appSmoke(testCtx("app.smoke"), {
        project: "./Missing.xcodeproj",
        scheme: "Missing",
        tapId: "save"
      })
    ).rejects.toThrow(/bundle-id/i);
  });
});

function testCtx(
  command: string,
  overrides: Partial<CommandContext["options"]> = {}
): CommandContext {
  return {
    command,
    startedAt: "2026-05-18T00:00:00.000Z",
    source: "test",
    strategy: "unit",
    artifacts: [],
    warnings: [],
    options: {
      json: true,
      verbose: false,
      dryRun: false,
      requireConfirmation: false,
      confirmPublicWrite: false,
      keepArtifacts: false,
      logContent: false,
      includePrivateDetails: false,
      closeAfterDryRun: false,
      ...overrides
    }
  };
}
