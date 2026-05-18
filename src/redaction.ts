import { createHash } from "crypto";
import type { EdgeTab, NotificationItem } from "./types";

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /access[_-]?token["'=:\s]+[A-Za-z0-9._~+/=-]+/gi,
  /refresh[_-]?token["'=:\s]+[A-Za-z0-9._~+/=-]+/gi,
  /password["'=:\s]+[^\s&]+/gi,
  /cookie["'=:\s]+[^;\s]+/gi,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  /\b(?:\+?\d[\d .()-]{7,}\d)\b/g
];

export function redactText(value: string): string {
  return SECRET_PATTERNS.reduce((text, pattern) => text.replace(pattern, "[redacted]"), value);
}

export function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function previewText(value: string, max = 80): string {
  const compact = redactText(value).replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, Math.max(0, max - 1))}...`;
}

export function redactUrlToOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/`;
  } catch {
    return "[redacted-url]";
  }
}

export function maybeRedactTab(tab: EdgeTab, includePrivateDetails: boolean): EdgeTab {
  if (includePrivateDetails) {
    return { ...tab, title: redactText(tab.title), url: redactText(tab.url) };
  }
  return {
    ...tab,
    title: tab.title ? "[redacted title]" : "",
    url: redactUrlToOrigin(tab.url)
  };
}

export function redactNotificationItem(
  item: NotificationItem,
  includePrivateDetails: boolean
): NotificationItem {
  return {
    ...item,
    actor: includePrivateDetails ? redactText(item.actor) : "Name redacted unless requested",
    summary: redactText(item.summary),
    url: includePrivateDetails ? item.url : null
  };
}
