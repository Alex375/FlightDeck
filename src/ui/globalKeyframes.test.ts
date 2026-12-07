// Keyframe names are GLOBAL across the app's plain stylesheets (only *.module.css scopes them),
// and when two @keyframes share a name the one loaded last replaces the other whole — silently,
// in every place that uses the name. That happened once: the Soft step shimmer
// (conductor-layouts.css) took over the activity line's "Thinking…" sweep
// (conductor-conversation.css) in every layout, Classic included. A name may be defined once.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function globalStylesheets(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...globalStylesheets(p));
    else if (e.name.endsWith(".css") && !e.name.endsWith(".module.css")) out.push(p);
  }
  return out;
}

describe("global @keyframes names", () => {
  it("are each defined once across the plain stylesheets", () => {
    const seen = new Map<string, string[]>();
    for (const file of globalStylesheets(SRC)) {
      const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(/@(?:-webkit-)?keyframes\s+([A-Za-z0-9_-]+)/g)) {
        const at = relative(SRC, file).split(sep).join("/");
        seen.set(m[1], [...(seen.get(m[1]) ?? []), at]);
      }
    }
    const dupes = [...seen].filter(([, files]) => files.length > 1);
    expect(dupes).toEqual([]);
  });

  it("the activity line and the Soft step shimmer each run their own", () => {
    const conv = readFileSync(join(SRC, "ui/conductor-conversation.css"), "utf8");
    const layouts = readFileSync(join(SRC, "ui/conductor-layouts.css"), "utf8");
    expect(conv).toMatch(/\.cv-act-shimmer\s*\{[^}]*animation:cv-act-shimmer\b/);
    expect(layouts).toMatch(/\.cv-step-t\s*\{[^}]*animation:cv-step-shimmer\b/);
  });
});
