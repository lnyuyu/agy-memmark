import { resolve } from "./registry.js";
import { fitSections, sectionBytes, snapshotSections, type SnapshotScope } from "./render.js";
import { type Config, storeRelative } from "./store.js";

const cardBytes = 8 * 1024;
const cardLines = 200;

export function largeCard(path: string, text: string, bytes: number, complete = true) {
  const lines = complete
    ? text.split(/\r\n|[\r\n]/).length - Number(!text || /[\r\n]$/.test(text))
    : null;
  if (bytes > cardBytes || (lines !== null && lines > cardLines))
    return { kind: "large-card", path, bytes, lines, maxBytes: cardBytes, maxLines: cardLines };
}

export async function snapshotWarnings(c: Config, cwd: string, otherSlots: string[] = []) {
  const warnings = [];
  let current: SnapshotScope = { state: "global", slot: "", identity: null };
  try {
    current = await resolve(c.root, cwd);
  } catch {
    warnings.push({ kind: "snapshot-unavailable", scope: "workspace" });
  }
  const scopes: SnapshotScope[] = [current];
  for (const slot of otherSlots.sort()) {
    if (slot !== current.slot) scopes.push({ state: "active", slot, identity: null });
  }
  for (const scope of scopes) {
    const name = scope.slot ? "projects/" + scope.slot : "global";
    try {
      const sections = await snapshotSections(c, scope);
      if (sections.length === 1) continue;
      const paths: string[] = [];
      const readLimited: string[] = [];
      let bytes = -1, lines = 0;
      for (const section of sections) {
        if (section.file) {
          const file = storeRelative(c.root, section.file);
          paths.push(file);
          if (section.readLimited) readLimited.push(file);
        }
        lines += section.rows.length;
        bytes += sectionBytes(section.rows);
      }
      const over = bytes > c.bytes || lines > c.lines;
      if (!over && !readLimited.length && bytes < c.bytes * 0.8 && lines < c.lines * 0.8)
        continue;
      let kind = "snapshot-near-limit";
      if (readLimited.length) kind = "snapshot-read-limit";
      if (over) kind = "snapshot-over-limit";
      const clipped: string[] = [];
      if (over) fitSections(sections, c, file => clipped.push(storeRelative(c.root, file)));
      warnings.push({
        kind, scope: name, paths, bytes, lines, maxBytes: c.bytes, maxLines: c.lines,
        ...(over && { clipped }),
        ...(readLimited.length > 0 && { readLimited }),
      });
    } catch {
      warnings.push({ kind: "snapshot-unavailable", scope: name });
    }
  }
  return warnings;
}
