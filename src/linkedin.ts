import { AutomationError } from "./errors";
import {
  evalJson,
  frontWindowBounds,
  openOrActivateUrl,
  readActivePage,
  waitForActiveTab
} from "./edge";
import { appendEvent, prepareArtifactDir, removeArtifacts, writeMarkdownArtifact } from "./artifacts";
import { logPublicWrite } from "./logging";
import { captureScreenshot, ocrImage } from "./screen";
import { previewText, redactNotificationItem, sha256 } from "./redaction";
import { axSnapshot } from "./primitives";
import type {
  Artifact,
  CommandContext,
  NotificationItem,
  NotificationResultData,
  ResultWarning
} from "./types";

const LINKEDIN_NOTIFICATIONS_URL = "https://www.linkedin.com/notifications/";
const LINKEDIN_FEED_URL = "https://www.linkedin.com/feed/";

interface DomNotificationResult {
  loggedOut: boolean;
  unreadCountVisible: number | null;
  items: Array<{
    text: string;
    isUnread: boolean;
    href: string | null;
  }>;
}

interface ComposerMutationResult {
  ok: boolean;
  reason?: string;
  accountLabel?: string;
  text?: string;
  visibleText?: string;
  buttonText?: string;
}

export async function linkedinNotifications(ctx: CommandContext): Promise<NotificationResultData> {
  ctx.source = "edge-current-profile";
  ctx.strategy = "apple-events-js";
  await appendEvent(ctx, { event: "linkedin.notifications.start" });
  await openOrActivateUrl(
    LINKEDIN_NOTIFICATIONS_URL,
    { domain: "linkedin.com", urlContains: "/notifications" },
    { reuseTab: true, allowFirst: true, timeoutMs: 15_000 }
  );
  await waitForActiveTab((tab) => tab.url.includes("linkedin.com"), 15_000);

  try {
    await waitForLinkedInNotificationsReady();
    const dom = await evalJson<DomNotificationResult>(notificationsDomJs(), { timeoutMs: 10_000 });
    if (dom.loggedOut) throw loginRequired();
    const items = normalizeNotificationItems(dom.items, ctx.options.includePrivateDetails);
    const data: NotificationResultData = {
      hasNotifications: items.length > 0 || Number(dom.unreadCountVisible ?? 0) > 0,
      unreadCountVisible: dom.unreadCountVisible,
      items,
      readMethod: "dom"
    };
    await writeNotificationSummary(ctx, data);
    await appendEvent(ctx, {
      event: "linkedin.notifications.success",
      method: "dom",
      itemCount: data.items.length
    });
    return data;
  } catch (error) {
    if (error instanceof AutomationError && error.code === "login_required") throw error;
    ctx.warnings.push(asWarning("dom_unavailable", error));
  }

  try {
    ctx.strategy = "accessibility";
    const snapshot = await axSnapshot(ctx, {
      active: true,
      maxDepth: 6,
      maxChildren: 240,
      persist: ctx.options.keepArtifacts,
      redacted: true
    });
    const activeText = axText(snapshot).join("\n");
    if (isLoginText(activeText, LINKEDIN_NOTIFICATIONS_URL)) throw loginRequired();
    const items = normalizeNotificationItems(
      activeText
        .split(/\n{2,}/)
        .map((text) => ({ text, isUnread: /\bunread\b/i.test(text), href: null }))
        .filter((item) => /notification|reacted|commented|viewed|mentioned|follow/i.test(item.text))
        .slice(0, 10),
      ctx.options.includePrivateDetails
    );
    if (items.length > 0) {
      const data: NotificationResultData = {
        hasNotifications: true,
        unreadCountVisible: null,
        items,
        readMethod: "accessibility"
      };
      await writeNotificationSummary(ctx, data);
      return data;
    }
  } catch (error) {
    if (error instanceof AutomationError && error.code === "login_required") throw error;
    ctx.warnings.push(asWarning("accessibility_unavailable", error));
  }

  ctx.strategy = "ocr";
  const bounds = await frontWindowBounds();
  const screenshot = await captureScreenshot(ctx, {
    name: "linkedin-notifications",
    ...(bounds ? { bounds } : {}),
    retention: "debug-only"
  });
  const ocr = await ocrImage(screenshot.path);
  const text = ocr.map((row) => row.text).join("\n");
  if (isLoginText(text, LINKEDIN_NOTIFICATIONS_URL)) throw loginRequired([screenshot]);
  const items = normalizeNotificationItems(
    text
      .split(/\n{2,}|\n(?=[A-Z][^\n]{2,80}\n)/)
      .map((chunk) => ({ text: chunk, isUnread: /\bunread\b/i.test(chunk), href: null }))
      .filter((item) => /reacted|commented|viewed|mentioned|follow|notification/i.test(item.text))
      .slice(0, 10),
    ctx.options.includePrivateDetails
  );
  const data: NotificationResultData = {
    hasNotifications: items.length > 0,
    unreadCountVisible: null,
    items,
    readMethod: "ocr"
  };
  await writeNotificationSummary(ctx, data);
  if (!ctx.options.keepArtifacts) {
    ctx.artifacts = await removeArtifacts(ctx.artifacts, (artifact) => artifact.path === screenshot.path);
  }
  return data;
}

export async function linkedinPost(ctx: CommandContext, text: string): Promise<Record<string, unknown>> {
  ctx.source = "edge-current-profile";
  ctx.strategy = "apple-events-js";
  validatePostText(text);
  if (ctx.options.requireConfirmation && !ctx.options.confirmPublicWrite) {
    throw new AutomationError({
      code: "unsafe_write",
      message: "Public write confirmation is required.",
      remediation: "Rerun with --confirm-public-write after verifying the exact --text content.",
      retrySafe: false,
      exitCode: 5
    });
  }

  await appendEvent(ctx, {
    event: "linkedin.post.start",
    dryRun: ctx.options.dryRun,
    submittedTextHash: sha256(text)
  });
  await openOrActivateUrl(
    LINKEDIN_FEED_URL,
    { domain: "linkedin.com", urlContains: "/feed" },
    { reuseTab: true, allowFirst: true, timeoutMs: 15_000 }
  );
  await waitForActiveTab((tab) => tab.url.includes("linkedin.com"), 15_000);

  const loginState = await evalJson<{ loggedOut: boolean }>(loginStateJs(), { timeoutMs: 8_000 });
  if (loginState.loggedOut) throw loginRequired();

  const opened = await evalJson<ComposerMutationResult>(openComposerJs(), {
    allowMutate: true,
    timeoutMs: 10_000
  });
  if (!opened.ok) {
    throw new AutomationError({
      code: "selector_not_found",
      message: opened.reason ?? "Could not open the LinkedIn post composer.",
      remediation: "Open LinkedIn manually and verify the feed composer is visible.",
      retrySafe: true,
      exitCode: 3
    });
  }

  await Bun.sleep(700);
  const inserted = await evalJson<ComposerMutationResult>(setComposerTextJs(text), {
    allowMutate: true,
    timeoutMs: 10_000
  });
  if (!inserted.ok) {
    throw new AutomationError({
      code: "selector_not_found",
      message: inserted.reason ?? "Could not find the LinkedIn composer text field.",
      remediation: "Verify the composer is open and rerun the dry-run command.",
      retrySafe: true,
      exitCode: 3
    });
  }

  const visibleText = normalizeComposerText(inserted.visibleText ?? "");
  const expectedText = normalizeComposerText(text);
  const accountLabel = inserted.accountLabel ?? opened.accountLabel;
  if (!accountLabel) {
    const screenshot = await captureFailureScreenshot(ctx, "linkedin-post-identity-missing");
    throw new AutomationError({
      code: "verification_failed",
      message: "LinkedIn composer account identity was not visible.",
      remediation:
        "Do not submit. Open LinkedIn manually and verify the composer shows the intended account before retrying.",
      retrySafe: true,
      exitCode: 4,
      ...(screenshot ? { artifacts: [screenshot] } : {})
    });
  }
  if (visibleText !== expectedText) {
    const screenshot = await captureFailureScreenshot(ctx, "linkedin-post-text-mismatch");
    throw new AutomationError({
      code: "composer_text_mismatch",
      message: "The visible LinkedIn composer text did not match the provided --text exactly.",
      remediation: "Do not submit. Inspect the failure screenshot and rerun the dry-run.",
      retrySafe: true,
      exitCode: 4,
      details: {
        expectedHash: sha256(expectedText),
        visibleHash: sha256(visibleText),
        visiblePreview: previewText(visibleText)
      },
      ...(screenshot ? { artifacts: [screenshot] } : {})
    });
  }

  const base = {
    action: "linkedin.post",
    target: accountLabel,
    submittedTextHash: sha256(text),
    submittedTextPreview: previewText(text),
    verified: false
  };

  if (ctx.options.dryRun) {
    let closedAfterDryRun = false;
    if (ctx.options.closeAfterDryRun) {
      const closed = await evalJson<ComposerMutationResult>(closeComposerJs(), {
        allowMutate: true,
        timeoutMs: 8_000
      });
      closedAfterDryRun = closed.ok;
      if (!closed.ok) ctx.warnings.push({ code: "dry_run_close_failed", message: closed.reason ?? "Could not close composer after dry-run." });
    }
    await logPublicWrite({
      command: ctx.command,
      targetService: "linkedin",
      text,
      verificationOutcome: "dry_run_ready",
      dryRun: true,
      logContent: ctx.options.logContent
    });
    await appendEvent(ctx, { event: "linkedin.post.dry_run_ready" });
    return {
      ...base,
      dryRun: true,
      verified: true,
      closedAfterDryRun,
      verification: {
        method: "composer-visible-text",
        message: "Composer text matches exactly. Nothing was submitted."
      }
    };
  }

  await logPublicWrite({
    command: ctx.command,
    targetService: "linkedin",
    text,
    verificationOutcome: "submit_attempted",
    dryRun: false,
    logContent: ctx.options.logContent
  });

  const submitted = await evalJson<ComposerMutationResult>(submitComposerJs(), {
    allowMutate: true,
    timeoutMs: 10_000
  });
  if (!submitted.ok) {
    const screenshot = await captureFailureScreenshot(ctx, "linkedin-post-submit-failed");
    throw new AutomationError({
      code: "selector_not_found",
      message: submitted.reason ?? "Could not find an enabled Post button.",
      remediation: "Verify the composer is open and the Post button is enabled.",
      retrySafe: true,
      exitCode: 3,
      ...(screenshot ? { artifacts: [screenshot] } : {})
    });
  }

  let verified: Awaited<ReturnType<typeof waitForPostVerification>>;
  try {
    verified = await waitForPostVerification(text);
  } catch (error) {
    ctx.warnings.push(asWarning("post_verification_error", error));
    verified = { ok: false };
  }
  if (!verified.ok) {
    const screenshot = await captureFailureScreenshot(ctx, "linkedin-post-verification-failed");
    await logPublicWrite({
      command: ctx.command,
      targetService: "linkedin",
      text,
      verificationOutcome: "submission_not_verified",
      dryRun: false,
      logContent: ctx.options.logContent
    });
    throw new AutomationError({
      code: "submission_not_verified",
      message: "LinkedIn submission could not be verified after clicking Post.",
      remediation: "Check LinkedIn manually before retrying to avoid duplicate posts.",
      retrySafe: false,
      exitCode: 4,
      ...(screenshot ? { artifacts: [screenshot] } : {})
    });
  }

  await logPublicWrite({
    command: ctx.command,
    targetService: "linkedin",
    text,
    verificationOutcome: "verified",
    dryRun: false,
    logContent: ctx.options.logContent
  });
  await appendEvent(ctx, { event: "linkedin.post.verified" });
  return {
    ...base,
    verified: true,
    verification: verified.verification
  };
}

export function normalizeNotificationItems(
  rawItems: Array<{ text: string; isUnread: boolean; href: string | null }>,
  includePrivateDetails: boolean
): NotificationItem[] {
  return rawItems
    .map((raw) => {
      const text = raw.text.replace(/\s+/g, " ").trim();
      if (!text) return null;
      const age = text.match(/\b(\d+\s*(?:m|h|d|w|mo|yr)|now|just now)\b/i)?.[1] ?? null;
      const withoutAge = age ? text.replace(age, "").trim() : text;
      const actor = inferActor(withoutAge);
      const kind = inferNotificationKind(withoutAge);
      const summary = summarizeNotification(withoutAge, actor, includePrivateDetails);
      return redactNotificationItem(
        {
          source: "linkedin",
          kind,
          actor,
          summary,
          age,
          isUnread: raw.isUnread,
          url: raw.href
        },
        includePrivateDetails
      );
    })
    .filter((item): item is NotificationItem => item !== null)
    .slice(0, 10);
}

function notificationsDomJs(): string {
  return `
(() => {
  const text = document.body?.innerText || "";
  const loggedOut = /\\b(Sign in|Join now|Forgot password|session expired)\\b/i.test(text) &&
    !/Notifications/i.test(document.title || "");
  const badge = document.querySelector('[data-test-global-nav-link="notifications"] .notification-badge, [aria-label*="Notifications"] .notification-badge');
  const unreadText = badge ? badge.textContent || "" : "";
  const unreadCountVisible = Number((unreadText.match(/\\d+/) || [])[0] || NaN);
  const candidates = Array.from(document.querySelectorAll('main li, main article, [data-view-name*="notification"], .nt-card'))
    .map((node) => {
      const element = node;
      const raw = (element.innerText || element.textContent || "").trim();
      const link = element.querySelector && element.querySelector('a[href]') ? element.querySelector('a[href]').href : null;
      const aria = (element.getAttribute && (element.getAttribute('aria-label') || "")) || "";
      return {
        text: raw || aria,
        isUnread: /unread/i.test(raw + " " + aria) || element.matches('[aria-current], .unread, [data-test-notification-unread="true"]'),
        href: link
      };
    })
    .filter((item) => item.text && item.text.length > 8)
    .filter((item, index, all) => all.findIndex((other) => other.text === item.text) === index)
    .slice(0, 10);
  return JSON.stringify({
    loggedOut,
    ready: loggedOut || /Notifications/i.test(document.title || text) || candidates.length > 0 || /No notifications|You're all caught up/i.test(text),
    unreadCountVisible: Number.isFinite(unreadCountVisible) ? unreadCountVisible : null,
    items: candidates
  });
})()
`;
}

function loginStateJs(): string {
  return `
(() => {
  const text = document.body?.innerText || "";
  return JSON.stringify({
    loggedOut: /\\b(Sign in|Join now|Forgot password|session expired)\\b/i.test(text) && /linkedin/i.test(location.hostname)
  });
})()
`;
}

function openComposerJs(): string {
  return `
(() => {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const candidates = Array.from(document.querySelectorAll('button, [role="button"]'));
  const button = candidates.find((element) =>
    visible(element) && /start a post|create a post|post/i.test((element.innerText || element.getAttribute("aria-label") || "").trim())
  );
  if (!button) return JSON.stringify({ ok: false, reason: "composer_button_not_found" });
  button.click();
  const account = (
    document.querySelector('[data-test-actor-name], .share-creation-state__member-name, [class*="member-name"], [class*="actor"] [aria-hidden="true"]')?.textContent || ""
  ).trim() || null;
  return JSON.stringify({ ok: true, accountLabel: account });
})()
`;
}

function setComposerTextJs(text: string): string {
  return `
(() => {
  const text = ${JSON.stringify(text)};
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const editors = Array.from(document.querySelectorAll('[contenteditable="true"], textarea'));
  const editor = editors.find((element) => visible(element) && /textbox|text/i.test((element.getAttribute("role") || "") + " " + (element.getAttribute("aria-label") || ""))) || editors.find(visible);
  if (!editor) return JSON.stringify({ ok: false, reason: "composer_editor_not_found" });
  editor.focus();
  if (editor.tagName === "TEXTAREA") {
    editor.value = text;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    editor.textContent = "";
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("insertText", false, text);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  }
  const visibleText = (editor.innerText || editor.value || editor.textContent || "").replace(/\\u00a0/g, " ");
  const account = (
    document.querySelector('[data-test-actor-name], .share-creation-state__member-name, [class*="member-name"], [class*="actor"] [aria-hidden="true"]')?.textContent || ""
  ).trim() || null;
  return JSON.stringify({ ok: true, visibleText, accountLabel: account });
})()
`;
}

function submitComposerJs(): string {
  return `
(() => {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const candidates = Array.from(document.querySelectorAll('button, [role="button"]'));
  const button = candidates.find((element) =>
    visible(element) &&
    !element.disabled &&
    /^(post|publish)$/i.test((element.innerText || element.getAttribute("aria-label") || "").trim())
  );
  if (!button) return JSON.stringify({ ok: false, reason: "post_button_not_found" });
  button.click();
  return JSON.stringify({ ok: true, buttonText: (button.innerText || button.getAttribute("aria-label") || "").trim() });
})()
`;
}

function closeComposerJs(): string {
  return `
(() => {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const closeButton = Array.from(document.querySelectorAll('button, [role="button"]'))
    .find((element) => visible(element) && /^(close|dismiss|cancel)$/i.test((element.innerText || element.getAttribute("aria-label") || "").trim()));
  if (!closeButton) return JSON.stringify({ ok: false, reason: "close_button_not_found" });
  closeButton.click();
  setTimeout(() => {
    const discard = Array.from(document.querySelectorAll('button, [role="button"]'))
      .find((element) => /discard|leave|close/i.test((element.innerText || element.getAttribute("aria-label") || "").trim()));
    if (discard) discard.click();
  }, 100);
  return JSON.stringify({ ok: true });
})()
`;
}

async function waitForPostVerification(text: string): Promise<{
  ok: boolean;
  verification?: { method: string; message: string };
}> {
  const textHash = sha256(normalizeComposerText(text));
  const snippet = `
(() => {
  const bodyText = (document.body?.innerText || "").replace(/\\u00a0/g, " ");
  const toast = Array.from(document.querySelectorAll('[role="alert"], .artdeco-toast-item, [aria-live]'))
    .map((node) => node.innerText || node.textContent || "")
    .find((value) => /post|shared|published|success/i.test(value));
  const exactVisible = bodyText.includes(${JSON.stringify(text)});
  return JSON.stringify({ toast: toast || null, exactVisible });
})()
`;
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    const result = await evalJson<{ toast: string | null; exactVisible: boolean }>(snippet, {
      timeoutMs: 5_000
    });
    if (result.toast) {
      return { ok: true, verification: { method: "visible-toast", message: result.toast } };
    }
    if (result.exactVisible) {
      return {
        ok: true,
        verification: {
          method: "visible-feed-card",
          message: `Exact submitted text is visible (${textHash}).`
        }
      };
    }
    await Bun.sleep(750);
  }
  return { ok: false };
}

async function captureFailureScreenshot(ctx: CommandContext, name: string) {
  try {
    const bounds = await frontWindowBounds();
    return captureScreenshot(ctx, {
      name,
      ...(bounds ? { bounds } : {}),
      retention: "debug-only"
    });
  } catch (error) {
    ctx.warnings.push(asWarning("failure_screenshot_unavailable", error));
    return null;
  }
}

async function writeNotificationSummary(
  ctx: CommandContext,
  data: NotificationResultData
): Promise<void> {
  const dir = await prepareArtifactDir(ctx);
  const lines = [
    "# LinkedIn Notifications",
    "",
    `Read method: ${data.readMethod}`,
    `Unread count visible: ${data.unreadCountVisible ?? "unknown"}`,
    `Items: ${data.items.length}`,
    "",
    ...data.items.map(
      (item, index) =>
        `${index + 1}. ${item.isUnread ? "[unread] " : ""}${item.summary}${item.age ? ` (${item.age})` : ""}`
    )
  ];
  await writeMarkdownArtifact(ctx, `${dir}/summary.md`, lines.join("\n"), "Markdown summary");
}

function validatePostText(text: string): void {
  const configuredMax = Number(process.env.AUTOMATIONHUB_LINKEDIN_POST_MAX ?? "3000");
  const max = Number.isInteger(configuredMax) && configuredMax >= 1 && configuredMax <= 10_000
    ? configuredMax
    : 3000;
  if (!text.trim()) {
    throw new AutomationError({
      code: "unsafe_write",
      message: "LinkedIn post text is empty.",
      remediation: "Pass exact final text with --text.",
      retrySafe: false,
      exitCode: 5
    });
  }
  if (text.length > max) {
    throw new AutomationError({
      code: "unsafe_write",
      message: `LinkedIn post text is longer than the configured limit (${max}).`,
      remediation: "Shorten --text or raise AUTOMATIONHUB_LINKEDIN_POST_MAX intentionally.",
      retrySafe: false,
      exitCode: 5
    });
  }
}

function axText(value: unknown): string[] {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    for (const key of ["title", "value", "description"]) {
      const text = record[key];
      if (typeof text === "string" && text.trim()) out.push(text.trim());
    }
    visit(record.children);
    visit(record.windows);
  };
  visit(value);
  return [...new Set(out)];
}

function normalizeComposerText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ").trim();
}

function inferActor(text: string): string {
  const compact = text.trim();
  const match = compact.match(/^(.{2,80}?)(?:\s+(?:reacted|commented|mentioned|viewed|started|followed|invited|accepted)\b|:)/i);
  return (match?.[1] ?? "LinkedIn member").trim();
}

function inferNotificationKind(text: string): string {
  if (/reacted/i.test(text)) return "reaction";
  if (/commented/i.test(text)) return "comment";
  if (/mentioned|tagged/i.test(text)) return "mention";
  if (/viewed/i.test(text)) return "profile_view";
  if (/follow/i.test(text)) return "follow";
  if (/birthday|anniversary/i.test(text)) return "milestone";
  return "notification";
}

function summarizeNotification(text: string, actor: string, includePrivateDetails: boolean): string {
  const withoutActor = text.startsWith(actor) ? text.slice(actor.length).trim() : text;
  if (includePrivateDetails) return withoutActor || "LinkedIn notification";
  return stripProbableLeadingName(withoutActor || text) || "LinkedIn notification";
}

function stripProbableLeadingName(text: string): string {
  return text
    .replace(/^([A-Z][\p{L}.'-]+(?:\s+[A-Z][\p{L}.'-]+){0,3}|[A-Z][\p{L}0-9&.' -]{2,80})\s+(reacted|commented|mentioned|viewed|started|followed|invited|accepted|liked|shared|sent|posted|endorsed)\b/iu, "Someone $2")
    .replace(/^([A-Z][\p{L}.'-]+(?:\s+[A-Z][\p{L}.'-]+){0,3}|[A-Z][\p{L}0-9&.' -]{2,80})\s+/u, "Someone ");
}

async function waitForLinkedInNotificationsReady(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const state = await evalJson<{ loggedOut: boolean; ready: boolean }>(notificationsDomJs(), {
      timeoutMs: 5_000
    });
    if (state.loggedOut || state.ready) return;
    await Bun.sleep(500);
  }
  throw new AutomationError({
    code: "verification_failed",
    message: "LinkedIn notifications page did not reach a readable state.",
    remediation: "Check the page manually, then retry.",
    retrySafe: true,
    exitCode: 4
  });
}

function isLoginText(text: string, url: string): boolean {
  return /linkedin/i.test(url) && /\b(Sign in|Join now|Forgot password|session expired)\b/i.test(text);
}

function loginRequired(artifacts: Artifact[] = []) {
  return new AutomationError({
    code: "login_required",
    message: "LinkedIn appears to require login in the current Edge profile.",
    remediation: "Log into LinkedIn in Microsoft Edge, then rerun the workflow.",
    retrySafe: true,
    exitCode: 1,
    artifacts
  });
}

function asWarning(code: string, error: unknown): ResultWarning {
  return {
    code,
    message: error instanceof Error ? error.message : String(error)
  };
}
