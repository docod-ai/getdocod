import fs from "node:fs";
import path from "node:path";
import { die, atomicWriteFileSync, withQueueLock } from "./fs.mjs";
import { yload, ydump } from "./frontmatter.mjs";
import { loadModel, docsRoot } from "./model.mjs";

/* ────────────────────────────────────────── external-questions: the writer */

// The queue's write door. Born from a field incident (2026-08-14): three
// reverses of one diagnostic run appended in parallel by rewriting the whole
// file — the YAML stopped parsing and EIGHT prior entries vanished
// (EXT-001..006 and EXT-007..008, per the loss report the agents left as
// comments in the restored file); with the queue corrupted, `status` showed
// zero open questions. Two legs fix it: this command is the SINGLE WRITER
// (O_EXCL lock + candidate→parse→assert→write), and `verify` gained the
// per-family sequence check that makes any loss computable. Prevention is
// best-effort — an agent can still hand-edit — detection is mechanical.

function eqFile(root, inst) {
  return path.join(root, docsRoot(inst), "decisions", "external-questions.yaml");
}

function parseQueueOrDie(f, raw, why) {
  let items = [];
  if (raw.trim()) {
    try { items = yload(raw) || []; }
    catch (e) {
      die(`✗ the queue DOES NOT PARSE — refusing to ${why} over a corrupted file (writing would bury the evidence of what corrupted it).\n  ${String(e.message).split("\n")[0]}\n  Inspect ${f}, restore it (entries are append-only — git history has every one), then retry.`);
    }
    if (!Array.isArray(items)) die(`✗ the queue is not a YAML list: ${f} — inspect it before writing`);
  }
  return items;
}

function cmdQuestion(root, sub, pos, opt) {
  const { inst } = loadModel(root);
  const f = eqFile(root, inst);
  if (sub === "add") {
    const question = opt("--question"), owner = opt("--owner"), askedBy = opt("--asked-by");
    const blocking = (opt("--blocking") || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!question || !owner || !askedBy)
      die('usage: docod.mjs question add --question "..." --owner <who-outside> --asked-by <agent> [--blocking art1,art2]');
    return withQueueLock(f, () => {
      const raw = fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : "";
      const items = parseQueueOrDie(f, raw, "append");
      // Next id in the CANONICAL family (EQ-nn). Other id families may exist
      // in the field (grandfathered — renumbering breaks the traceability of
      // documents that cite them); they are verify's to watch, never this
      // command's to touch.
      let max = 0;
      for (const it of items) {
        const m = /^EQ-(\d+)$/.exec(String(it?.id ?? ""));
        if (m) max = Math.max(max, parseInt(m[1], 10));
      }
      const id = "EQ-" + String(max + 1).padStart(2, "0");
      const entry = {
        id, question, owner, asked_by: askedBy,
        at: new Date().toISOString().slice(0, 10),
        ...(blocking.length ? { blocking } : {}),
        state: "open",
      };
      // candidate → parse → assert → write: the full future file must parse
      // and contain exactly one new entry BEFORE anything touches disk —
      // appending first and checking later is how the field queue nearly
      // buried its own corruption.
      const header = raw ? "" :
        "# external-questions — the single queue of questions only an OUTSIDE owner\n" +
        "# can close (spec/artifacts.yaml § external-questions). Append via\n" +
        "# `docod.mjs question add` — hand-edits race, and a race has already lost entries.\n";
      const block = ydump([entry], { sortKeys: false, lineWidth: 100 });
      const candidate = (raw ? raw.replace(/\n*$/, "\n\n") : header) + block;
      let parsed = null;
      try { parsed = yload(candidate); } catch (e) { die(`✗ INTERNAL: candidate does not parse — nothing was written.\n  ${String(e.message).split("\n")[0]}`); }
      const hits = (Array.isArray(parsed) ? parsed : []).filter((it) => String(it?.id ?? "") === id);
      if (hits.length !== 1) die(`✗ INTERNAL: candidate holds ${hits.length} '${id}' entries, expected exactly 1 — nothing was written`);
      if ((Array.isArray(parsed) ? parsed.length : 0) !== items.length + 1)
        die(`✗ INTERNAL: candidate holds ${parsed.length} entries, expected ${items.length + 1} — nothing was written`);
      atomicWriteFileSync(f, candidate);
      const back = yload(fs.readFileSync(f, "utf-8"));
      if (!(Array.isArray(back) && back.some((it) => String(it?.id ?? "") === id && (it.state ?? "open") === "open")))
        die(`✗ post-write assert FAILED for ${id} — inspect ${f} now`);
      console.log(`✓ ${id} appended (open) → owner: ${owner}`);
      console.log(`  asked by ${askedBy}${blocking.length ? " · blocking: " + blocking.join(", ") : ""} · the status chases it on every run`);
      return 0;
    });
  }
  if (sub === "answer") {
    const id = pos[1], by = opt("--by"), answer = opt("--answer");
    if (!id || !by || !answer)
      die('usage: docod.mjs question answer <id> --by <who-answered> --answer "verbatim answer"');
    if (!fs.existsSync(f)) die(`✗ no queue at ${f}`);
    return withQueueLock(f, () => {
      const raw = fs.readFileSync(f, "utf-8");
      const items = parseQueueOrDie(f, raw, "edit");
      const hits = items.filter((it) => String(it?.id ?? "") === id);
      if (hits.length === 0) die(`✗ ${id} is not in the queue`);
      if (hits.length > 1) die(`✗ ${id} appears ${hits.length}× — duplicate ids need a human look (run verify) before an answer lands`);
      const it = hits[0];
      if ((it.state ?? "open") === "answered")
        die(`✗ ${id} is already answered (by ${it.answer?.by ?? "?"} on ${it.answer?.at ?? "?"}) — an entry never flips back`);
      // SURGICAL block replacement. The file's comments are part of the
      // record (the field file carries its own loss report as YAML comments);
      // a whole-file redump would erase them. Only this entry's lines are
      // rewritten; every other byte stays.
      const lines = raw.split("\n");
      const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const idRe = new RegExp(`^\\s*(-\\s+)?id:\\s*['"]?${esc}['"]?\\s*(#.*)?$`);
      let idLine = -1;
      for (let i = 0; i < lines.length; i++) if (idRe.test(lines[i])) { idLine = i; break; }
      if (idLine < 0) die(`✗ INTERNAL: could not locate the '${id}' line in the raw file — nothing was written`);
      let start = idLine;
      while (start > 0 && !/^- /.test(lines[start])) start--;
      if (!/^- /.test(lines[start])) die(`✗ INTERNAL: could not locate the '- ' opener of ${id} — nothing was written`);
      let end = start + 1; // exclusive; stops before the next top-level entry
      while (end < lines.length && !/^- /.test(lines[end])) end++;
      // trailing comment/blank lines belong to the FILE, not to the block
      let keepFrom = end;
      while (keepFrom > start + 1 && (/^\s*$/.test(lines[keepFrom - 1]) || /^\s*#/.test(lines[keepFrom - 1]))) keepFrom--;
      const updated = { ...it, state: "answered", answer: { text: answer, by, at: new Date().toISOString().slice(0, 10) } };
      const newBlock = ydump([updated], { sortKeys: false, lineWidth: 100 }).replace(/\n$/, "");
      const candidate = [...lines.slice(0, start), ...newBlock.split("\n"), ...lines.slice(keepFrom)].join("\n");
      let parsed = null;
      try { parsed = yload(candidate); } catch (e) { die(`✗ INTERNAL: candidate does not parse — nothing was written.\n  ${String(e.message).split("\n")[0]}`); }
      if (!Array.isArray(parsed) || parsed.length !== items.length)
        die(`✗ INTERNAL: candidate holds ${Array.isArray(parsed) ? parsed.length : "?"} entries, expected ${items.length} — nothing was written`);
      const after = parsed.filter((x) => String(x?.id ?? "") === id);
      if (after.length !== 1 || after[0].state !== "answered" || after[0].answer?.by !== by)
        die(`✗ INTERNAL: candidate does not carry the answered ${id} — nothing was written`);
      atomicWriteFileSync(f, candidate);
      const back = yload(fs.readFileSync(f, "utf-8"));
      if (!(Array.isArray(back) && back.some((x) => String(x?.id ?? "") === id && x.state === "answered")))
        die(`✗ post-write assert FAILED for ${id} — inspect ${f} now`);
      console.log(`✓ ${id} → answered (by ${by}, recorded verbatim) — the entry never leaves the file`);
      return 0;
    });
  }
  die('usage: docod.mjs question add --question "..." --owner <who> --asked-by <agent> [--blocking a,b]\n       docod.mjs question answer <id> --by <who> --answer "..."');
}

export { eqFile, parseQueueOrDie, cmdQuestion };
