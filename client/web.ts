import { Platform } from "react-native";

/** So long after the start somebody may be at work already, so nothing opens by itself any more. */
const START_MS = 60_000;

interface Page {
  performance?: { now(): number; getEntriesByType(type: "navigation"): { name: string }[] };
  adeOpenedAtStart?: boolean;
}

/**
 * True once per start of the desktop app or of its page in a browser, and only when that start had no
 * place of its own to go to: a link and a page that is loaded again both keep their place. Always false in
 * the phone apps, where a pressed notification starts the app and nothing tells the plugin about it.
 */
export function takeAppStart(): boolean {
  if (Platform.OS !== "web") return false;
  // On the page, not in this module: a plugin that is reloaded is a new module.
  const page = globalThis as unknown as Page;
  const first = page.performance?.getEntriesByType("navigation")[0]?.name;
  if (!first || page.adeOpenedAtStart || page.performance!.now() > START_MS) return false;
  page.adeOpenedAtStart = true;
  return /^[a-z-]+:\/\/[^/]*\/?(index\.html)?([?#].*)?$/i.test(first);
}
