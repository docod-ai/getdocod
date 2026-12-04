import fs from "node:fs";
import crypto from "node:crypto";
import { load as _yload, dump as _ydump, CORE_SCHEMA } from "../vendor/js-yaml.mjs";
import { atomicWriteFileSync } from "./fs.mjs";

// YAML 1.2 core: dates stay STRINGS ("2026-07-17"), as the file says.
// The default schema (1.1) would convert them into Date — and reserialization
// would mutate the user's file. The runtime neither lies nor "improves" what it read.
export const yload = (s) => _yload(s, { schema: CORE_SCHEMA });
export const ydump = (o, opts = {}) => _ydump(o, { schema: CORE_SCHEMA, ...opts });
export { CORE_SCHEMA };

export function fmClose(raw) {
  // Index of the CLOSING frontmatter delimiter: a LINE that is exactly `---`
  // (trailing blanks tolerated) — the search is ANCHORED to line starts.
  // The old unanchored indexOf("---", 3) matched the first "---" SUBSTRING
  // anywhere, so an ASCII comment rule (`# --------`) INSIDE the frontmatter
  // truncated it right there: every key below the rule silently became body
  // prose, verify stayed green (the keys it checks sat above the rule), and
  // a diagnostic's whole `report:` block vanished from the render. Field
  // case, two agents in one run. Returns the index of the `---` itself, so
  // every caller's slice(3, i2) / slice(i2 + 3) shape — and therefore the
  // computed body hash of every healthy file — is unchanged.
  const re = /\r?\n---[ \t]*(?=\r?\n|$)/g;
  re.lastIndex = 3;
  const m = re.exec(raw);
  return m ? m.index + (m[0].charCodeAt(0) === 13 ? 2 : 1) : -1;
}

export function sha16(s) {
  return "sha256:" + crypto.createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16);
}

export function sha256Text(raw) {
  let body = raw;
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) body = raw.slice(i2 + 3);
  }
  return "sha256:" + crypto.createHash("sha256").update(body, "utf-8").digest("hex").slice(0, 16);
}

export function sha256Body(p) {
  // Hash of the content EXCLUDING the frontmatter — same rule as staleness:
  // touching status/approval must not invalidate the approval itself.
  return sha256Text(fs.readFileSync(p, "utf-8"));
}

export function readFrontmatter(p) {
  const raw = fs.readFileSync(p, "utf-8");
  if (!raw.startsWith("---")) return [{}, raw];
  const i2 = fmClose(raw);
  if (i2 < 0) return [{}, raw];
  try {
    return [yload(raw.slice(3, i2)) || {}, raw.slice(i2 + 3)];
  } catch {
    return [{}, raw];
  }
}

export function writeFrontmatter(p, fm) {
  const raw = fs.readFileSync(p, "utf-8");
  let body = raw;
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) body = raw.slice(i2 + 3);
  }
  atomicWriteFileSync(p, "---\n" + ydump(fm, { sortKeys: false }) + "---" + body);
}
