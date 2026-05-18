#!/usr/bin/env bun
import { getBoolean, getFlag, getNumberFlag, globalOptions, parseArgv } from "./args";
import {
  appendEvent,
  makeFailure,
  makeSuccess,
  isoNow,
  persistResultArtifact,
  prepareArtifactDir,
  writeJsonArtifact
} from "./artifacts";
import { AutomationError, expectedErrorFromUnknown } from "./errors";
import {
  activateTab,
  evalJson,
  filterTabs,
  listTabs,
  openUrl,
  readActivePage,
  redactTabsForOutput,
  selectTab,
  waitForActiveTab,
  waitForStableActiveTab,
  wrapUserJs
} from "./edge";
import { redactText } from "./redaction";
import { permissionsStatus, promptPermissions } from "./permissions";
import { linkedinNotifications, linkedinPost } from "./linkedin";
import { appSmoke, appSnapshot } from "./app";
import {
  installLaunchdWorkflow,
  runWorkflow,
  runWorkflowFile,
  validateWorkflowFile,
  workflowLast
} from "./workflows";
import {
  appsList,
  axSearch,
  axSnapshot,
  inputClick,
  inputHotkey,
  inputType,
  screenScreenshot,
  waitUntil,
  windowsList
} from "./primitives";
import type { AutomationResult, CommandContext, TabSelector } from "./types";

async function main(): Promise<void> {
  const parsed = parseArgv(Bun.argv.slice(2));
  const options = globalOptions(parsed.flags);
  const command = parsed.tokens.length >= 2
    ? parsed.tokens.slice(0, 2).join(".")
    : parsed.tokens.join(".");
  const ctx: CommandContext = {
    command: command || "help",
    startedAt: isoNow(),
    options,
    artifacts: [],
    warnings: [],
    source: "automationhub",
    strategy: "cli"
  };

  try {
    await appendEvent(ctx, { event: "command.start" });
    const data = await dispatch(ctx, parsed.tokens, parsed.flags);
    const result = makeSuccess(ctx, data);
    await appendEvent(ctx, { event: "command.success" });
    await maybePersistResult(ctx, result);
    output(result, options.json);
    process.exitCode = 0;
  } catch (error) {
    await appendEvent(ctx, {
      event: "command.failure",
      error: expectedErrorFromUnknown(error).code
    }).catch(() => undefined);
    const failure = makeFailure(ctx, error);
    await maybePersistResult(ctx, failure).catch(() => undefined);
    output(failure, options.json);
    process.exitCode = expectedErrorFromUnknown(error).exitCode;
  }
}

async function dispatch(
  ctx: CommandContext,
  tokens: string[],
  flags: Map<string, string | boolean>
): Promise<unknown> {
  const [scope, action, third] = tokens;
  if (!scope || scope === "help" || getBoolean(flags, "help")) return help();

  if (scope === "doctor") {
    ctx.command = "doctor";
    ctx.source = "macos-local";
    ctx.strategy = "doctor-checks";
    const checks = await permissionsStatus();
    return { checks };
  }

  if (scope === "permissions") {
    if (action === "status") {
      ctx.command = "permissions.status";
      ctx.source = "macos-local";
      ctx.strategy = "doctor-checks";
      return { checks: await permissionsStatus() };
    }
    if (action === "prompt") {
      ctx.command = "permissions.prompt";
      ctx.source = "macos-local";
      ctx.strategy = "system-settings";
      return await promptPermissions();
    }
  }

  if (scope === "edge") {
    return edgeCommand(ctx, action, third, tokens.slice(2), flags);
  }

  if (scope === "apps" && action === "list") {
    ctx.command = "apps.list";
    ctx.source = "macos-accessibility";
    ctx.strategy = "system-events";
    return appsList();
  }

  if (scope === "windows") {
    if (action === "list") {
      ctx.command = "windows.list";
      ctx.source = "macos-accessibility";
      ctx.strategy = "system-events";
      const bundleId = getFlag(flags, "bundle-id");
      return windowsList({
        ...(bundleId ? { bundleId } : {}),
        active: getBoolean(flags, "active")
      });
    }
    if (action === "active") {
      ctx.command = "windows.active";
      ctx.source = "macos-accessibility";
      ctx.strategy = "system-events";
      return windowsList({ active: true });
    }
  }

  if (scope === "ax" && action === "snapshot") {
    ctx.command = "ax.snapshot";
    ctx.source = "macos-accessibility";
    ctx.strategy = "swift-ax";
    const bundleId = getFlag(flags, "bundle-id");
    return axSnapshot(ctx, {
      ...(bundleId ? { bundleId } : {}),
      active: getBoolean(flags, "active"),
      maxDepth: clampNumber(getNumberFlag(flags, "max-depth", 3) ?? 3, 1, 8, "max-depth"),
      maxChildren: clampNumber(getNumberFlag(flags, "max-children", 80) ?? 80, 1, 500, "max-children")
    });
  }

  if (scope === "ax" && action === "search") {
    ctx.command = "ax.search";
    ctx.source = "macos-accessibility";
    ctx.strategy = "swift-ax";
    const bundleId = getFlag(flags, "bundle-id");
    const searchOptions: Parameters<typeof axSearch>[1] = {
      maxDepth: clampNumber(getNumberFlag(flags, "max-depth", 6) ?? 6, 1, 8, "max-depth"),
      maxChildren: clampNumber(getNumberFlag(flags, "max-children", 200) ?? 200, 1, 500, "max-children"),
      limit: clampNumber(getNumberFlag(flags, "limit", 25) ?? 25, 1, 200, "limit"),
      persist: getBoolean(flags, "keep-ax-artifact")
    };
    const role = getFlag(flags, "role");
    const labelContains = getFlag(flags, "label-contains");
    const valueContains = getFlag(flags, "value-contains");
    const descriptionContains = getFlag(flags, "description-contains");
    const identifier = getFlag(flags, "identifier");
    if (bundleId) searchOptions.bundleId = bundleId;
    if (getBoolean(flags, "active")) searchOptions.active = true;
    if (role) searchOptions.role = role;
    if (labelContains) searchOptions.labelContains = labelContains;
    if (valueContains) searchOptions.valueContains = valueContains;
    if (descriptionContains) searchOptions.descriptionContains = descriptionContains;
    if (identifier) searchOptions.identifier = identifier;
    return axSearch(ctx, searchOptions);
  }

  if (scope === "screen" && action === "screenshot") {
    ctx.command = "screen.screenshot";
    ctx.source = "macos-screen";
    ctx.strategy = "screencapture";
    const name = getFlag(flags, "name");
    return screenScreenshot(ctx, {
      ...(name ? { name } : {}),
      fullScreen: getBoolean(flags, "full-screen")
    });
  }

  if (scope === "input") {
    ctx.source = "macos-input";
    if (action === "click") {
      ctx.command = "input.click";
      ctx.strategy = "coregraphics";
      return inputClick(
        requiredNumberFlag(flags, "x", "input click requires --x."),
        requiredNumberFlag(flags, "y", "input click requires --y.")
      );
    }
    if (action === "type") {
      ctx.command = "input.type";
      ctx.strategy = "system-events";
      return inputType(requireFlag(flags, "text", "input type requires --text."));
    }
    if (action === "hotkey") {
      ctx.command = "input.hotkey";
      ctx.strategy = "system-events";
      return inputHotkey(requireFlag(flags, "keys", "input hotkey requires --keys."));
    }
  }

  if (scope === "wait" && action === "until") {
    ctx.command = "wait.until";
    ctx.source = "automationhub";
    ctx.strategy = "poll";
    const selector = selectorFromFlags(flags);
    if (Object.keys(selector).length === 0) {
      throw new AutomationError({
        code: "invalid_request",
        message: "wait until requires at least one selector.",
        remediation: "Pass --domain, --url-contains, --title-contains, or --active.",
        retrySafe: false,
        exitCode: 5
      });
    }
    return waitUntil(selector, clampNumber(getNumberFlag(flags, "timeout-ms", 10_000) ?? 10_000, 250, 120_000, "timeout-ms"));
  }

  if (scope === "linkedin") {
    if (action === "notifications") {
      ctx.command = "linkedin.notifications";
      return linkedinNotifications(ctx);
    }
    if (action === "post") {
      ctx.command = "linkedin.post";
      const text = getFlag(flags, "text");
      if (!text) {
        throw new AutomationError({
          code: "unsafe_write",
          message: "linkedin post requires exact --text.",
          remediation: "Rerun with --text containing the exact final post content.",
          retrySafe: false,
          exitCode: 5
        });
      }
      return linkedinPost(ctx, text);
    }
  }

  if (scope === "app") {
    if (action === "snapshot") {
      ctx.command = "app.snapshot";
      const bundleId = getFlag(flags, "bundle-id");
      if (!bundleId) {
        throw new AutomationError({
          code: "invalid_request",
          message: "app snapshot requires --bundle-id.",
          remediation: "Pass the running app bundle identifier.",
          retrySafe: false,
          exitCode: 5
        });
      }
      return appSnapshot(ctx, bundleId);
    }
    if (action === "smoke") {
      ctx.command = "app.smoke";
      const smokeOptions: {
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
      } = {
        scheme: requireFlag(flags, "scheme", "app smoke requires --scheme.")
      };
      const project = getFlag(flags, "project");
      const workspace = getFlag(flags, "workspace");
      const destination = getFlag(flags, "destination");
      const bundleId = getFlag(flags, "bundle-id");
      const appPath = getFlag(flags, "app-path");
      const tapId = getFlag(flags, "tap-id");
      const typeId = getFlag(flags, "type-id");
      const text = getFlag(flags, "text");
      if (project) smokeOptions.project = project;
      if (workspace) smokeOptions.workspace = workspace;
      if (destination) smokeOptions.destination = destination;
      if (bundleId) smokeOptions.bundleId = bundleId;
      if (appPath) smokeOptions.appPath = appPath;
      if (tapId) smokeOptions.tapId = tapId;
      if (typeId) smokeOptions.typeId = typeId;
      if (text) smokeOptions.text = text;
      smokeOptions.runTests = getBoolean(flags, "test");
      return appSmoke(ctx, smokeOptions);
    }
  }

  if (scope === "workflow") {
    if (action === "run") {
      ctx.command = `workflow.run.${third ?? ""}`;
      const file = getFlag(flags, "file");
      if (file) return runWorkflowFile(ctx, file);
      if (!third) throw missingWorkflow();
      return runWorkflow(ctx, third);
    }
    if (action === "install-launchd") {
      ctx.command = `workflow.install-launchd.${third ?? ""}`;
      if (!third) throw missingWorkflow();
      return installLaunchdWorkflow(
        ctx,
        third,
        getNumberFlag(flags, "interval-minutes") ?? 60
      );
    }
    if (action === "last") {
      ctx.command = `workflow.last.${third ?? ""}`;
      if (!third) throw missingWorkflow();
      return workflowLast(third);
    }
    if (action === "validate") {
      ctx.command = "workflow.validate";
      return validateWorkflowFile(requireFlag(flags, "file", "workflow validate requires --file."));
    }
  }

  throw new AutomationError({
    code: "invalid_request",
    message: `Unknown command: ${tokens.join(" ")}`,
    remediation: "Run automationctl help for supported commands.",
    retrySafe: false,
    exitCode: 5
  });
}

async function edgeCommand(
  ctx: CommandContext,
  action: string | undefined,
  third: string | undefined,
  positionals: string[],
  flags: Map<string, string | boolean>
): Promise<unknown> {
  ctx.source = "edge-current-profile";
  const selector = selectorFromFlags(flags);

  if (action === "tabs") {
    ctx.command = "edge.tabs";
    ctx.strategy = "apple-events-tabs";
    const tabs = filterTabs(await listTabs(), selector);
    const broad = !selector.domain && !selector.urlContains && !selector.titleContains && !selector.active;
    if (broad && !getBoolean(flags, "all")) {
      return {
        count: tabs.length,
        redacted: true,
        tabs: [],
        message: "Broad tab details are hidden by default. Pass --all to list redacted origins, or add a selector such as --domain."
      };
    }
    const outputTabs = redactTabsForOutput(
      tabs,
      ctx.options.includePrivateDetails,
      selector
    );
    return {
      count: tabs.length,
      redacted: !ctx.options.includePrivateDetails && broad,
      tabs: outputTabs
    };
  }

  if (action === "activate") {
    ctx.command = "edge.activate";
    ctx.strategy = "apple-events-tabs";
    const tab = await selectTab(selector, { allowFirst: getBoolean(flags, "first") });
    await activateTab(tab);
    return { activated: redactTabsForOutput([tab], ctx.options.includePrivateDetails, selector)[0] };
  }

  if (action === "open") {
    ctx.command = "edge.open";
    ctx.strategy = "apple-events-navigation";
    const url = third;
    if (!url) {
      throw new AutomationError({
        code: "invalid_request",
        message: "edge open requires a URL.",
        remediation: "Pass a full http:// or https:// URL.",
        retrySafe: false,
        exitCode: 5
      });
    }
    await openUrl(url, getBoolean(flags, "reuse-tab"));
    await waitForActiveTab((tab) => tab.url.includes(new URL(url).hostname), 15_000);
    const active = await waitForStableActiveTab(5_000);
    return { opened: url, reuseTab: getBoolean(flags, "reuse-tab"), active };
  }

  if (action === "js") {
    ctx.command = "edge.js";
    ctx.strategy = "apple-events-js";
    const snippet = positionals.join(" ").trim();
    if (!snippet) {
      throw new AutomationError({
        code: "invalid_request",
        message: "edge js requires a JavaScript expression.",
        remediation: "Example: automationctl edge js 'document.title' --json",
        retrySafe: false,
        exitCode: 5
      });
    }
    if (referencesSecretStorage(snippet)) {
      throw new AutomationError({
        code: "unsafe_write",
        message: "edge js cannot read cookie, storage, password, or authorization data.",
        remediation: "Use a workflow-specific extractor that redacts sensitive fields.",
        retrySafe: false,
        exitCode: 5
      });
    }
    const result = await evalJson<Record<string, unknown>>(wrapUserJs(snippet), {
      userSupplied: true,
      policySource: snippet,
      allowMutate: getBoolean(flags, "allow-mutate"),
      timeoutMs: 10_000
    });
    if (result.ok === false) {
      throw new AutomationError({
        code: "verification_failed",
        message: String(result.error ?? "JavaScript expression failed."),
        remediation: "Fix the JavaScript expression and retry.",
        retrySafe: true,
        exitCode: 4,
        details: { expression: snippet }
      });
    }
    const safeResult = ctx.options.includePrivateDetails ? result : redactUnknown(result);
    const serialized = JSON.stringify(safeResult);
    if (serialized.length > 20_000) {
      const dir = await prepareArtifactDir(ctx);
      await writeJsonArtifact(ctx, `${dir}/edge-js-result.json`, safeResult, "Large JavaScript result");
      return { resultSummary: summarizeLargeValue(safeResult) };
    }
    return safeResult;
  }

  if (action === "read-active") {
    ctx.command = "edge.read-active";
    ctx.strategy = "apple-events-js";
    const maxChars = clampNumber(getNumberFlag(flags, "max-chars", 12_000) ?? 12_000, 1, 50_000, "max-chars");
    const page = await readActivePage(maxChars);
    return {
      title: ctx.options.includePrivateDetails ? page.title : redactText(page.title),
      url: ctx.options.includePrivateDetails ? page.url : "[redacted-url]",
      text: ctx.options.includePrivateDetails ? page.text : redactText(page.text),
      truncated: page.truncated
    };
  }

  throw new AutomationError({
    code: "invalid_request",
    message: "Unknown edge command.",
    remediation: "Use edge tabs, edge activate, edge open, edge js, or edge read-active.",
    retrySafe: false,
    exitCode: 5
  });
}

function selectorFromFlags(flags: Map<string, string | boolean>): TabSelector {
  const selector: TabSelector = {};
  const domain = getFlag(flags, "domain");
  const urlContains = getFlag(flags, "url-contains");
  const titleContains = getFlag(flags, "title-contains");
  if (domain) selector.domain = domain;
  if (urlContains) selector.urlContains = urlContains;
  if (titleContains) selector.titleContains = titleContains;
  if (getBoolean(flags, "active")) selector.active = true;
  return selector;
}

function requireFlag(flags: Map<string, string | boolean>, name: string, message: string): string {
  const value = getFlag(flags, name);
  if (!value) {
    throw new AutomationError({
      code: "invalid_request",
      message,
      remediation: `Pass --${name}.`,
      retrySafe: false,
      exitCode: 5
    });
  }
  return value;
}

function missingWorkflow(): AutomationError {
  return new AutomationError({
    code: "invalid_request",
    message: "Workflow name is required.",
    remediation: "Use workflow run notification-check.",
    retrySafe: false,
    exitCode: 5
  });
}

function summarizeLargeValue(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (value && typeof value === "object") {
    return { type: "object", keys: Object.keys(value as Record<string, unknown>).slice(0, 20) };
  }
  return { type: typeof value };
}

async function maybePersistResult(ctx: CommandContext, result: AutomationResult): Promise<void> {
  await persistResultArtifact(ctx, result);
}

function output(result: AutomationResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.ok) {
    console.log(`${result.command}: ok`);
    if (result.artifacts.length > 0) {
      console.log("Artifacts:");
      for (const artifact of result.artifacts) console.log(`- ${artifact.path}`);
    }
  } else {
    console.error(`${result.command}: ${result.error.code}: ${result.error.message}`);
    console.error(`Remediation: ${result.error.remediation}`);
  }
}

function help(): Record<string, unknown> {
  return {
    commands: [
      "doctor",
      "permissions status",
      "permissions prompt",
      "AutomationHub JSON-RPC helper: bin/AutomationHub",
      "apps list",
      "windows list [--active|--bundle-id <id>]",
      "windows active",
      "edge tabs [--domain ...] [--include-private-details]",
      "edge activate --url-contains ...",
      "edge open <url> [--reuse-tab]",
      "edge js <expression>",
      "edge read-active [--max-chars <n>]",
      "ax snapshot [--active|--bundle-id <id>]",
      "ax search [--role <AXRole>] [--label-contains <text>] [--value-contains <text>]",
      "screen screenshot",
      "input click --x <points> --y <points>",
      "input type --text <text>",
      "input hotkey --keys command+shift+4",
      "wait until [--domain ...] [--url-contains ...]",
      "linkedin notifications",
      "linkedin post --text <exact text> [--dry-run]",
      "app snapshot --bundle-id <id>",
      "app smoke --project <xcodeproj> --scheme <scheme> [--test] [--destination <destination>] [--bundle-id <id>] [--tap-id <id>] [--type-id <id> --text <text>]",
      "workflow run notification-check",
      "workflow run --file <workflow.yaml>",
      "workflow validate --file <workflow.yaml>",
      "workflow install-launchd notification-check --interval-minutes 60 [--dry-run]",
      "workflow last notification-check"
    ],
    globalFlags: [
      "--json",
      "--verbose",
      "--artifact-dir <path>",
      "--dry-run",
      "--require-confirmation",
      "--confirm-public-write",
      "--keep-artifacts",
      "--log-content",
      "--include-private-details",
      "--close-after-dry-run",
      "--full-screen",
      "--keep-ax-artifact"
    ]
  };
}

function requiredNumberFlag(
  flags: Map<string, string | boolean>,
  name: string,
  message: string
): number {
  const value = getNumberFlag(flags, name);
  if (value === undefined) {
    throw new AutomationError({
      code: "invalid_request",
      message,
      remediation: `Pass --${name} with a numeric value.`,
      retrySafe: false,
      exitCode: 5
    });
  }
  return value;
}

function clampNumber(value: number, min: number, max: number, name: string): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new AutomationError({
      code: "invalid_request",
      message: `--${name} must be between ${min} and ${max}.`,
      remediation: `Pass a bounded --${name} value.`,
      retrySafe: false,
      exitCode: 5
    });
  }
  return value;
}

function referencesSecretStorage(snippet: string): boolean {
  return /\b(document\.cookie|localStorage|sessionStorage|indexedDB|Authorization|password|passwd|token)\b/i.test(snippet);
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactUnknown);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactUnknown(item)])
  );
}

await main();
