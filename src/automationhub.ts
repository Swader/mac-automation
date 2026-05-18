#!/usr/bin/env bun
import { permissionsStatus, promptPermissions } from "./permissions";
import {
  activateTab,
  evalJson,
  filterTabs,
  listTabs,
  openUrl,
  redactTabsForOutput,
  selectTab,
  waitForActiveTab,
  waitForStableActiveTab,
  wrapUserJs
} from "./edge";
import { redactText } from "./redaction";
import {
  appsList,
  axSnapshot,
  inputClick,
  inputHotkey,
  inputType,
  screenScreenshot,
  waitUntil,
  windowsList
} from "./primitives";
import { globalOptions } from "./args";
import { isoNow } from "./artifacts";
import type { CommandContext, TabSelector } from "./types";

interface JsonRpcRequest {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const stdin = await new Response(Bun.stdin.stream()).text();
for (const line of stdin.split(/\r?\n/).filter((entry) => entry.trim())) {
  const request = JSON.parse(line) as JsonRpcRequest;
  try {
    const result = await dispatch(request);
    console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, result }));
  } catch (error) {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id ?? null,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error)
      }
    }));
  }
}

async function dispatch(request: JsonRpcRequest): Promise<unknown> {
  const params = request.params ?? {};
  const ctx = helperContext(request.method);
  switch (request.method) {
    case "permissions.status":
      return permissionsStatus();
    case "permissions.prompt":
      return promptPermissions();
    case "apps.list":
      return appsList();
    case "windows.list":
      return windowsList({
        ...(typeof params.bundleId === "string" ? { bundleId: params.bundleId } : {}),
        active: params.active === true
      });
    case "edge.tabs.list":
      return helperTabsList(params);
    case "edge.tabs.activate": {
      const selector = selectorFromParams(params);
      const tab = await selectTab(selector, { allowFirst: params.first === true });
      await activateTab(tab);
      return { activated: redactTabsForOutput([tab], params.includePrivateDetails === true, selector)[0] };
    }
    case "edge.navigate": {
      const url = String(params.url ?? "");
      await openUrl(url, params.reuseTab === true);
      await waitForActiveTab((tab) => tab.url.includes(new URL(url).hostname), 15_000);
      return { active: await waitForStableActiveTab(5_000) };
    }
    case "edge.js.eval": {
      const source = String(params.source ?? "");
      if (referencesSecretStorage(source)) {
        throw new Error("edge.js.eval cannot read cookie, storage, password, token, or authorization data");
      }
      const result = await evalJson(wrapUserJs(source), {
        userSupplied: true,
        policySource: source,
        allowMutate: params.allowMutate === true
      });
      return params.includePrivateDetails === true ? result : redactUnknown(result);
    }
    case "ax.snapshot":
      return axSnapshot(ctx, {
        ...(typeof params.bundleId === "string" ? { bundleId: params.bundleId } : {}),
        active: params.active === true,
        maxDepth: typeof params.maxDepth === "number" ? params.maxDepth : 3,
        maxChildren: typeof params.maxChildren === "number" ? params.maxChildren : 80
      });
    case "screen.screenshot":
      return screenScreenshot(ctx, {
        ...(typeof params.name === "string" ? { name: params.name } : {})
      });
    case "input.click":
      return inputClick(Number(params.x), Number(params.y));
    case "input.type":
      return inputType(String(params.text ?? ""));
    case "input.hotkey":
      return inputHotkey(String(params.keys ?? ""));
    case "wait.until":
      return waitUntil((params.selector ?? {}) as TabSelector, typeof params.timeoutMs === "number" ? params.timeoutMs : 10_000);
    default:
      throw new Error(`Unknown AutomationHub method: ${request.method}`);
  }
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

async function helperTabsList(params: Record<string, unknown>): Promise<unknown> {
  const selector = selectorFromParams(params);
  const tabs = filterTabs(await listTabs(), selector);
  const broad = Object.keys(selector).length === 0;
  if (broad && params.all !== true) {
    return {
      count: tabs.length,
      redacted: true,
      tabs: [],
      message: "Broad tab details are hidden by default. Pass all:true or a selector."
    };
  }
  return {
    count: tabs.length,
    redacted: params.includePrivateDetails !== true && broad,
    tabs: redactTabsForOutput(tabs, params.includePrivateDetails === true, selector)
  };
}

function selectorFromParams(params: Record<string, unknown>): TabSelector {
  return {
    ...(typeof params.domain === "string" ? { domain: params.domain } : {}),
    ...(typeof params.urlContains === "string" ? { urlContains: params.urlContains } : {}),
    ...(typeof params.titleContains === "string" ? { titleContains: params.titleContains } : {}),
    ...(params.active === true ? { active: true } : {})
  };
}

function helperContext(command: string): CommandContext {
  return {
    command,
    startedAt: isoNow(),
    options: globalOptions(new Map()),
    artifacts: [],
    warnings: [],
    source: "AutomationHub",
    strategy: "json-rpc"
  };
}
