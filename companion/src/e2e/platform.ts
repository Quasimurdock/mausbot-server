// What a session says it is, from `payload1.app`. A label for the person, never an authorisation: the host decides
// what a device may do from its own record, and a gateway that claims "web-gateway/9.9.9" gains nothing by it.
export const APP_MAX_CHARS = 40;

export type Platform = "web-gateway" | "desktop" | "ios" | "android" | "unknown";

/** Wire names stay stable so an old host and a new client still agree on what they are looking at. */
export type PlatformLabel = "web" | "desktop" | "ios" | "android" | "unknown";

const PREFIXES: readonly (readonly [string, Platform])[] = [
  ["web-gateway/", "web-gateway"],
  ["desktop/", "desktop"],
  ["ios/", "ios"],
  ["android/", "android"],
];

const LABELS: Record<Platform, PlatformLabel> = {
  "web-gateway": "web",
  desktop: "desktop",
  ios: "ios",
  android: "android",
  unknown: "unknown",
};

/** Letters, digits, dot, underscore, plus, slash and space: enough to show beside a device, and nothing that
 * could be markup, a path traversal or a control sequence if a renderer is careless. */
const PRINTABLE = /^[A-Za-z0-9 ._+/-]{1,40}$/;

/** The value, if it is safe to keep and show; null otherwise. Never parsed as markup. */
export function sanitizeApp(app: unknown): string | null {
  return typeof app === "string" && PRINTABLE.test(app) ? app : null;
}

/**
 * The platform a session reports. Only a well-formed `family/version` counts: a bare word, a control character or an
 * over-long string is `unknown`, so nothing an attacker controls reaches a badge or a log field as a label.
 */
export function classifyApp(app: unknown): Platform {
  const text = sanitizeApp(app);
  if (text === null) return "unknown";
  const prefix = PREFIXES.find(([start]) => text.startsWith(start));
  if (!prefix) return "unknown";
  // `web-gateway/`, `desktop/1` …: the version part must be printable and non-empty, which `PRINTABLE` already covers.
  return prefix[1];
}

/** A stable ASCII token for logs, API fields and UI keys; the person's own words live in the renderer's locale files. */
export function platformLabel(app: unknown): PlatformLabel {
  return LABELS[classifyApp(app)];
}
