import fs from "node:fs";
import path from "node:path";
import { isFileSafe } from "./fs.mjs";
import { yload, fmClose, sha16, sha256Body, readFrontmatter, writeFrontmatter } from "./frontmatter.mjs";
import { findInstances } from "./model.mjs";

/* ─────────────────────────────────── the approval envelope (graduated-gate) */

// The approval never kept the text it blessed — only its hash — so "compare
// against the approved version" was impossible without a VCS the runtime
// refuses to depend on. The ENVELOPE closes that: every approval records a
// structural FINGERPRINT of what it blessed (section count, heading
// structure, the explicit ID inventory, the inputs[] set, and a hash per
// PROTECTED section — the document's spine, declared per artifact in the
// registry by ordinal, language-neutral). `approve --correction` compares
// the CURRENT document against the recorded fingerprint: the machine
// delimits the class, never the author ("just a correction" is the fork
// that burned 1.3.0). Inside the envelope, confirmation stays a HUMAN act
// with a recorded reason; outside it, the refusal NAMES the broken leg and
// the full ceremony applies. Diff size is deliberately not a leg: flipping
// `100ms` to `300ms` is one character and a semantic change — structure
// catches spines, thresholds do not.

export function computeEnvelope(caminho, art) {
  const raw = fs.readFileSync(caminho, "utf-8");
  let body = raw, fm = {};
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) { try { fm = yload(raw.slice(3, i2)) || {}; } catch { /* envelope of an unparseable fm: body only */ } body = raw.slice(i2 + 3); }
  }
  const idRx = /\b([A-Z]{2,6}(?:-[A-Z]{2,6})*-\d{1,4})\b/g;  // the COVERAGE grammar — one ID vocabulary, not two
  const inputsTuples = (Array.isArray(fm.inputs) ? fm.inputs : [])
    .map((e) => [e?.artifact ?? "", e?.key ?? "", e?.external ? "ext" : "", e?.lineage ?? ""].join("|")).sort();
  const env = {
    sections: (body.match(/^## /gm) || []).length,
    headings: sha16((body.match(/^#{2,3} .*$/gm) || []).join("\n")),
    ids: [...new Set([...body.matchAll(idRx)].map((m) => m[1]))].sort(),
    inputs: sha16(inputsTuples.join("\n")),
  };
  const prot = Array.isArray(art?.protected) ? art.protected : [];
  if (prot.length) {
    const parts = body.split(/^## /m).slice(1);
    env.protected = {};
    for (const ord of prot) if (parts[ord - 1] != null) env.protected[String(ord)] = sha16(parts[ord - 1]);
  }
  return env;
}

export function envelopeDiff(rec, cur, art) {
  const broken = [];
  if (rec.sections !== cur.sections) broken.push(`section count changed: ${rec.sections} → ${cur.sections}`);
  if (rec.headings !== cur.headings) broken.push("heading structure changed — a section was renamed, reordered, added or removed");
  const recIds = new Set(rec.ids || []), curIds = new Set(cur.ids || []);
  const gone = [...recIds].filter((x) => !curIds.has(x)), born = [...curIds].filter((x) => !recIds.has(x));
  if (gone.length || born.length)
    broken.push(`the ID inventory changed${gone.length ? ` — vanished: ${gone.join(", ")}` : ""}${born.length ? ` — new: ${born.join(", ")}` : ""}`);
  if (rec.inputs !== cur.inputs) broken.push("the declared inputs[] set changed — an edge was added or dropped");
  for (const [ord, h] of Object.entries(rec.protected || {}))
    if ((cur.protected || {})[ord] !== h)
      broken.push(`protected section ${ord} ('${art?.sections?.[ord - 1] ?? "#" + ord}') changed — that is the document's spine, and a spine edit takes the full ceremony`);
  return broken;
}

export function previousOf(ap) {
  // ONE GENERATION OF LINEAGE (1.25.0). Every door that writes `approval`
  // overwrote the record it replaced and lost the content_hash the previous
  // approval blessed — the full door kept nothing, --correction kept {by, at}
  // without the hash, rebless kept only its reason. The field filled the hole
  // by hand: a `superseded_approval` key written by whoever re-approved,
  // never by the runtime, never read by it — a maintained mirror of what the
  // runtime discarded. The runtime records what it overwrites, at the moment
  // it overwrites it; the whole chain is git's, derived, never kept here.
  // The value this buys is concrete: a hash quoted downstream that matches
  // nothing today can be NAMED as the superseded approval it was copied
  // from, instead of "matches nothing" (verify's PROSE REFERENCES).
  if (!ap?.content_hash) return {};
  return { previous: { by: ap.by ?? "?", at: ap.at ?? "?", content_hash: ap.content_hash } };
}

export function buildApprovalRecord(caminho, selfArt, { by, prevApproval, hash = null, envelope = null, extra = {} }) {
  // SINGLE BUILDER for every approval door (approve, approve --correction,
  // rebless). Born from the 1.25.0 rebless omission: building the approval
  // object in three places let rebless drop `envelope`, breaking subsequent
  // `approve --correction` calls on reblessed documents.
  const h = hash ?? sha256Body(caminho);
  const env = envelope ?? (selfArt ? computeEnvelope(caminho, selfArt) : null);
  return {
    by,
    at: new Date().toISOString().slice(0, 10),
    content_hash: h,
    ...(env ? { envelope: env } : {}),
    ...extra,
    ...previousOf(prevApproval),
  };
}

export function repinDownstream(root, inst, arts, srcKey, oldHash, newHash) {
  // The correction's radius, executed instead of waived: every LIVE edge
  // that pinned the corrected artifact's previous hash moves to the new one.
  // Snapshot artifacts and snapshot/external edges are never touched (a
  // record stays a record — the rebless rule). Frontmatter only: downstream
  // approvals hash the body and stay valid by construction.
  let n = 0;
  for (const [, a] of Object.entries(arts)) {
    if (a.lineage === "snapshot" || a.format === "yaml") continue;
    for (const p of findInstances(a, root, inst, "*")) {
      if (!p.endsWith(".md") || !isFileSafe(p)) continue; // the glob can match directories — projectState's guard, here too
      const [fm] = readFrontmatter(p);
      if (!Array.isArray(fm.inputs)) continue;
      let touched = false;
      for (const e of fm.inputs) {
        if (e?.artifact !== srcKey || e.lineage === "snapshot" || e.external) continue;
        if (e.hash !== oldHash) continue;
        e.hash = newHash;
        e.repinned_by = `correction:${srcKey}:${new Date().toISOString().slice(0, 10)}`;
        touched = true;
      }
      if (touched) { writeFrontmatter(p, fm); n++; console.log(`  ↻ re-pinned ${path.relative(root, p)} (live edge on ${srcKey})`); }
    }
  }
  console.log(n
    ? `  ${n} downstream file(s) re-pinned — frontmatter only; their approvals hash the body and stay valid.`
    : "  no downstream live pin held the previous hash — nothing to re-pin.");
}
