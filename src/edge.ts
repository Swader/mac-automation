import { AutomationError } from "./errors";
import { osascript } from "./system";
import { maybeRedactTab } from "./redaction";
import type { Bounds, EdgeTab, TabSelector } from "./types";

const US = "\x1f";
const RS = "\x1e";

const EDGE_TABS_SCRIPT = `
set us to ASCII character 31
set rs to ASCII character 30
set rows to {}
tell application "System Events"
  if not (exists process "Microsoft Edge") then
    return ""
  end if
end tell
tell application "Microsoft Edge"
  repeat with wi from 1 to count of windows
    set w to window wi
    set activeIndex to active tab index of w
    set wbounds to bounds of w
    repeat with ti from 1 to count of tabs of w
      set t to tab ti of w
      set isActive to ((wi is 1) and (ti is activeIndex))
      set end of rows to ((wi as text) & us & (ti as text) & us & (isActive as text) & us & ((title of t) as text) & us & ((URL of t) as text) & us & ((item 1 of wbounds) as text) & us & ((item 2 of wbounds) as text) & us & ((item 3 of wbounds) as text) & us & ((item 4 of wbounds) as text))
    end repeat
  end repeat
end tell
set oldDelims to AppleScript's text item delimiters
set AppleScript's text item delimiters to rs
set output to rows as text
set AppleScript's text item delimiters to oldDelims
return output
`;

const EDGE_ACTIVATE_SCRIPT = `
on run argv
  set wi to (item 1 of argv) as integer
  set ti to (item 2 of argv) as integer
  tell application "Microsoft Edge"
    if (count of windows) < wi then error "target window missing"
    set active tab index of window wi to ti
    set index of window wi to 1
    activate
    delay 0.15
    return "ok"
  end tell
end run
`;

const EDGE_OPEN_SCRIPT = `
on run argv
  set targetUrl to item 1 of argv
  set reuseTab to item 2 of argv
  tell application "Microsoft Edge"
    activate
    if (count of windows) is 0 then
      make new window
      delay 0.2
    end if
    if reuseTab is "true" then
      set URL of active tab of front window to targetUrl
    else
      tell front window
        make new tab with properties {URL:targetUrl}
        set active tab index to count of tabs
      end tell
    end if
    return "ok"
  end tell
end run
`;

const EDGE_JS_SCRIPT = `
on run argv
  set jsSource to item 1 of argv
  tell application "Microsoft Edge"
    if (count of windows) is 0 then error "edge_not_running"
    tell active tab of front window
      return execute javascript jsSource
    end tell
  end tell
end run
`;

const EDGE_BOUNDS_SCRIPT = `
tell application "System Events"
  if not (exists process "Microsoft Edge") then return ""
end tell
tell application "Microsoft Edge"
  if (count of windows) is 0 then return ""
  set wbounds to bounds of front window
  return ((item 1 of wbounds) as text) & "," & ((item 2 of wbounds) as text) & "," & ((item 3 of wbounds) as text) & "," & ((item 4 of wbounds) as text)
end tell
`;

const MUTATING_JS_PATTERN =
  /\b(click|submit|remove|append|prepend|insert|dispatchEvent|fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|Function)\b|(?<![=!<>])=(?![=>])/i;

const READ_ONLY_JS_ALLOWLIST = new Set([
  "document.title",
  "document.URL",
  "document.body.innerText",
  "document.body.textContent",
  "location.href",
  "location.hostname",
  "location.pathname",
  "location.origin"
]);

export function parseTabRows(raw: string): EdgeTab[] {
  if (!raw.trim()) return [];
  return raw
    .split(RS)
    .filter(Boolean)
    .map((row) => {
      const parts = row.split(US);
      if (parts.length < 9) {
        throw new AutomationError({
          code: "parse_failed",
          message: "Edge tab enumeration returned an unexpected row shape.",
          remediation: "Rerun with --verbose. If this repeats, update the AppleScript parser.",
          retrySafe: true,
          details: { row }
        });
      }
      return {
        windowIndex: parseInteger(parts[0]!, "windowIndex"),
        tabIndex: parseInteger(parts[1]!, "tabIndex"),
        active: parts[2] === "true",
        title: parts[3]!,
        url: parts[4]!,
        bounds: {
          left: parseInteger(parts[5]!, "left"),
          top: parseInteger(parts[6]!, "top"),
          right: parseInteger(parts[7]!, "right"),
          bottom: parseInteger(parts[8]!, "bottom")
        }
      };
    });
}

export async function listTabs(): Promise<EdgeTab[]> {
  return parseTabRows(await osascript(EDGE_TABS_SCRIPT, [], 10_000));
}

export function filterTabs(tabs: EdgeTab[], selector: TabSelector): EdgeTab[] {
  return tabs.filter((tab) => {
    if (selector.active && !tab.active) return false;
    if (selector.domain && !urlMatchesDomain(tab.url, selector.domain)) return false;
    if (selector.urlContains && !tab.url.includes(selector.urlContains)) return false;
    if (
      selector.titleContains &&
      !tab.title.toLowerCase().includes(selector.titleContains.toLowerCase())
    ) {
      return false;
    }
    return true;
  });
}

export function redactTabsForOutput(
  tabs: EdgeTab[],
  includePrivateDetails: boolean,
  selector: TabSelector
): EdgeTab[] {
  const isBroad = !selector.domain && !selector.urlContains && !selector.titleContains && !selector.active;
  return tabs.map((tab) => maybeRedactTab(tab, includePrivateDetails || !isBroad));
}

export async function activateTab(tab: EdgeTab): Promise<void> {
  await osascript(EDGE_ACTIVATE_SCRIPT, [String(tab.windowIndex), String(tab.tabIndex)], 5_000);
}

export async function selectTab(
  selector: TabSelector,
  options: { allowFirst?: boolean } = {}
): Promise<EdgeTab> {
  const matches = filterTabs(await listTabs(), selector);
  if (matches.length === 0) {
    throw new AutomationError({
      code: "target_tab_not_found",
      message: "No Microsoft Edge tab matched the selector.",
      remediation: "Open the target page or use edge open with --reuse-tab.",
      retrySafe: true,
      exitCode: 3,
      details: { selector }
    });
  }
  if (matches.length > 1 && !options.allowFirst) {
    throw new AutomationError({
      code: "ambiguous_target",
      message: "Multiple Microsoft Edge tabs matched the selector.",
      remediation: "Add --url-contains, --title-contains, --active, or --first to disambiguate.",
      retrySafe: true,
      exitCode: 5,
      details: {
        selector,
        matches: matches.map((tab) => ({
          windowIndex: tab.windowIndex,
          tabIndex: tab.tabIndex,
          url: "[redacted-url]"
        }))
      }
    });
  }
  return matches[0]!;
}

export async function openUrl(url: string, reuseTab: boolean): Promise<void> {
  validateHttpUrl(url);
  await osascript(EDGE_OPEN_SCRIPT, [url, reuseTab ? "true" : "false"], 10_000);
}

export async function openOrActivateUrl(
  url: string,
  selector: TabSelector,
  options: { reuseTab?: boolean; allowFirst?: boolean; timeoutMs?: number } = {}
): Promise<EdgeTab> {
  const matches = filterTabs(await listTabs(), selector);
  if (matches.length > 0) {
    const tab = matches.length === 1 || options.allowFirst ? matches[0]! : undefined;
    if (!tab) {
      throw new AutomationError({
        code: "ambiguous_target",
        message: "Multiple Microsoft Edge tabs matched the workflow target.",
        remediation: "Close duplicate target tabs or run with a more specific selector.",
        retrySafe: true,
        exitCode: 5
      });
    }
    await activateTab(tab);
    return tab;
  }
  await openUrl(url, options.reuseTab ?? false);
  await waitForActiveTab((tab) => tab.url.includes(new URL(url).hostname), options.timeoutMs ?? 12_000);
  return (await listTabs()).find((tab) => tab.active) ?? {
    windowIndex: 1,
    tabIndex: 1,
    active: true,
    title: "",
    url,
    bounds: { left: 0, top: 0, right: 0, bottom: 0 }
  };
}

export async function evalJs(
  js: string,
  options: { allowMutate?: boolean; userSupplied?: boolean; policySource?: string; timeoutMs?: number } = {}
): Promise<string> {
  const policySource = options.policySource ?? js;
  if (options.userSupplied && options.allowMutate) {
    throw new AutomationError({
      code: "unsafe_write",
      message: "Generic user-supplied Edge JavaScript cannot run in mutation mode.",
      remediation:
        "Use a workflow-specific write command with built-in verification, or add a dedicated primitive with an explicit safety policy.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (
    options.userSupplied &&
    !options.allowMutate &&
    (!isReadOnlyUserSnippet(policySource) || MUTATING_JS_PATTERN.test(policySource))
  ) {
    throw new AutomationError({
      code: "unsafe_write",
      message: "Arbitrary edge js is not allowed in read-only mode.",
      remediation:
        "Use a built-in read command such as edge read-active or an allowlisted expression like document.title.",
      retrySafe: false,
      exitCode: 5
    });
  }
  return osascript(EDGE_JS_SCRIPT, [js], options.timeoutMs ?? 10_000);
}

export async function evalJson<T>(
  js: string,
  options: { allowMutate?: boolean; userSupplied?: boolean; policySource?: string; timeoutMs?: number } = {}
): Promise<T> {
  const raw = await evalJs(js, options);
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new AutomationError({
      code: "parse_failed",
      message: "JavaScript evaluation did not return JSON.",
      remediation: "Use a JSON-serializable expression or inspect the raw artifact.",
      retrySafe: true,
      details: { raw: raw.slice(0, 500), error: String(error) }
    });
  }
}

export function wrapUserJs(snippet: string): string {
  return `
(() => {
  const snippet = ${JSON.stringify(snippet)};
  function safe(value) {
    if (value === undefined) return { type: "undefined" };
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return { value };
    try {
      return { value: JSON.parse(JSON.stringify(value)) };
    } catch {
      return { value: String(value) };
    }
  }
  try {
    return JSON.stringify({ ok: true, result: safe((0, eval)(snippet)) });
  } catch (error) {
    return JSON.stringify({ ok: false, error: String(error && error.message ? error.message : error) });
  }
})()
`;
}

export async function readActivePage(maxChars = 12_000): Promise<{
  title: string;
  url: string;
  text: string;
  truncated: boolean;
}> {
  return evalJson(`
(() => {
  const text = (document.body && document.body.innerText) ? document.body.innerText : "";
  const truncated = text.length > ${maxChars};
  return JSON.stringify({
    title: document.title || "",
    url: location.href,
    text: text.slice(0, ${maxChars}),
    truncated
  });
})()
`);
}

export async function waitForStableActiveTab(
  timeoutMs: number,
  quietMs = 750
): Promise<EdgeTab> {
  const started = Date.now();
  let lastKey = "";
  let stableSince = Date.now();
  let lastActive: EdgeTab | undefined;
  while (Date.now() - started < timeoutMs) {
    const active = (await listTabs()).find((tab) => tab.active);
    if (active) {
      lastActive = active;
      const key = `${active.title}\n${active.url}`;
      if (key !== lastKey) {
        lastKey = key;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= quietMs && active.url !== "about:blank") {
        return active;
      }
    }
    await Bun.sleep(250);
  }
  if (lastActive) return lastActive;
  throw new AutomationError({
    code: "verification_failed",
    message: "Timed out waiting for the active Edge tab to stabilize.",
    remediation: "Check whether the page is still loading and retry.",
    retrySafe: true,
    exitCode: 4
  });
}

export async function frontWindowBounds(): Promise<Bounds | null> {
  const raw = await osascript(EDGE_BOUNDS_SCRIPT, [], 5_000);
  if (!raw.trim()) return null;
  const [left, top, right, bottom] = raw.split(",").map((part) => Number(part));
  if ([left, top, right, bottom].some((value) => !Number.isFinite(value))) return null;
  return { left: left!, top: top!, right: right!, bottom: bottom! };
}

export async function waitForActiveTab(
  predicate: (tab: EdgeTab) => boolean,
  timeoutMs: number
): Promise<EdgeTab> {
  const start = Date.now();
  let lastActive: EdgeTab | undefined;
  while (Date.now() - start < timeoutMs) {
    const active = (await listTabs()).find((tab) => tab.active);
    if (active) {
      lastActive = active;
      if (predicate(active)) return active;
    }
    await Bun.sleep(250);
  }
  throw new AutomationError({
    code: "verification_failed",
    message: "Timed out waiting for the active Edge tab to reach the expected state.",
    remediation: "Check the network connection and target URL, then retry.",
    retrySafe: true,
    exitCode: 4,
    ...(lastActive
      ? { details: { lastActiveObserved: true } }
      : {})
  });
}

export function urlMatchesDomain(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const normalized = domain.toLowerCase().replace(/^\./, "");
    return host === normalized || host.endsWith(`.${normalized}`);
  } catch {
    return false;
  }
}

export function validateHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AutomationError({
      code: "invalid_request",
      message: "URL is not valid.",
      remediation: "Pass a full http:// or https:// URL.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AutomationError({
      code: "unsafe_write",
      message: "Only http:// and https:// URLs are allowed for browser navigation.",
      remediation: "Use a normal web URL.",
      retrySafe: false,
      exitCode: 5
    });
  }
}

function parseInteger(raw: string, field: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new AutomationError({
      code: "parse_failed",
      message: `Expected integer field ${field} in Edge tab output.`,
      remediation: "Rerun with --verbose. If this repeats, update the AppleScript parser.",
      retrySafe: true,
      details: { field, raw }
    });
  }
  return value;
}

function isReadOnlyUserSnippet(snippet: string): boolean {
  const trimmed = snippet.trim().replace(/;$/, "");
  if (READ_ONLY_JS_ALLOWLIST.has(trimmed)) return true;
  const stringify = trimmed.match(/^JSON\.stringify\((.*)\)$/);
  return !!stringify && READ_ONLY_JS_ALLOWLIST.has(stringify[1]!.trim());
}
