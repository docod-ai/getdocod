import fs from "node:fs";
import path from "node:path";
import { isFileSafe } from "../fs.mjs";
import { sha256Body, readFrontmatter } from "../frontmatter.mjs";
import { findInstances } from "../model.mjs";

function checkAdrLinks(ctx) {
  const { root, inst, arts, selfKey, selfArt, p, fm, body0, warns } = ctx;
  // Cited-but-undeclared guard: a body that cites ADR-nnnn the frontmatter does
  // not declare is a link the machine cannot check (declared-inputs-coverage).
  // SKIPPED for append-only logs (counsel): citing ADRs is their function —
  // the log is the ADR's prehistory, and warning on every entry is noise by
  // construction. And a document never cites ITSELF into staleness: the ADR's
  // own number (its `## structure` requires the ID in the title) is excluded —
  // an alert that fires on every ADR ever written trains the reader to skip
  // the line where a real problem will one day be.
  if (selfArt?.append_only) return;
  // Extract the ADR NUMBER from the key whatever its shape (slug "0004-sync"
  // or full path ".../adr/0004-sync...md") — slice(0,4) matched "docs" on
  // path keys and false-warned on EVERY declared ADR. When everything warns,
  // nothing warns.
  const declared = new Set();
  for (const i of (fm.inputs || [])) if (i.artifact === "adr") {
    const m = String(i.key ?? "").match(/(\d{3,4})/);
    if (m) declared.add(m[1].padStart(4, "0"));
  }
  let own = null;
  if (selfKey === "adr" || p.split(path.sep).includes("adr")) {
    const m = path.basename(p).match(/^(\d{3,4})-/);
    if (m) own = m[1].padStart(4, "0");
  }
  const cited = new Set([...body0.matchAll(/ADR-(\d{3,4})/g)].map(m => m[1].padStart(4, "0")));
  for (const n of cited) if (n !== own && ![...declared].some(k => k.startsWith(n)))
    warns.push(`body cites ADR-${n} but inputs[] does not declare it — undeclared link, invisible to staleness`);
  // STANDING ON A SUPERSEDED DECISION (1.28.0). An ADR is a snapshot: its
  // hash never goes stale, so a document that declares or cites an ADR
  // since SUPERSEDED kept every check green — the input still "matched".
  // The field coordinator found these by hand. Living documents only: a
  // record of a moment (a review, an evidence file, another ADR) observed
  // the decision that stood then, and does not rot.
  if (selfArt?.lineage !== "snapshot" && arts["adr"]) {
    const adrFiles = findInstances(arts["adr"], root, inst, "*").filter(f => f.endsWith(".md") && isFileSafe(f));
    for (const n of new Set([...declared, ...cited])) {
      if (n === own) continue;
      const f = adrFiles.find(x => path.basename(x).startsWith(n + "-"));
      if (!f) continue;
      const [afm, abody] = readFrontmatter(f);
      const byBody = (/\*\*Superseded by:\*\*\s*(ADR-\d{3,4})/.exec(abody) || [])[1];
      const by = afm.superseded_by ?? byBody ?? null;
      if (afm.status === "superseded" || by)
        warns.push(`depends on ADR-${n}, which is SUPERSEDED${by ? ` by ${String(by).replace(/^(\d)/, "ADR-$1")}` : ""} — this document stands on a decision that no longer does. Re-read it against the superseding ADR and re-cite, or say here why the old decision still governs this part`);
    }
  }
}

function checkSupersededKeyAndProseHashes(ctx) {
  const { root, inst, arts, fm, body0, warns } = ctx;
  // PROSE REFERENCES — the two rot vectors caught in the field, four times,
  // four owners. (a) A hash quoted in the BODY is a claim staleness does not
  // watch: one survived three rounds and an approval while wrong. Check it
  // against every current instance and the declared inputs; matching nothing
  // means it drifted or was born wrong.
  // THE HAND-MAINTAINED LINEAGE KEY (1.25.0). Field case, three artifacts:
  // the runtime overwrote every approval it replaced and kept no hash of the
  // previous one, so whoever re-approved wrote `superseded_approval` into the
  // frontmatter by hand — true lineage, read by nobody, and a mirror that rots
  // the first time an approve happens without the hand remembering. The
  // runtime now records the generation it overwrites (approval.previous, all
  // three doors). The hand key is READ here, never written, never rewritten:
  // its hashes count as superseded (below), and its presence is named.
  if (fm.superseded_approval != null)
    warns.push("frontmatter carries `superseded_approval` — a hand-maintained key the runtime never wrote and never read; since 1.25.0 every approve door records the approval it replaces in approval.previous, so the next approve through any door records this lineage itself. Then delete the hand key: a mirror kept by hand is right until the day someone forgets it, and that day it reassures");
  const citedHashes = [...body0.matchAll(/sha256:([0-9a-f]{8,64})/g)].map(m => m[1]);
  if (!citedHashes.length) return;
  const current = new Set();
  // superseded: hash prefix → "artifact (replaced on AT by BY)". The
  // runtime's own record first; the field's hand key read in ANY shape
  // (a deep scan for sha256 strings — the shape was never ours to fix).
  const superseded = new Map();
  for (const [k, a] of Object.entries(arts))
    for (const f of findInstances(a, root, inst, "*"))
      if ((f.endsWith(".md") || f.endsWith(".yaml")) && isFileSafe(f)) {
        current.add(sha256Body(f).slice("sha256:".length));
        if (!f.endsWith(".md")) continue;
        const [ofm] = readFrontmatter(f);
        const prev = ofm.approval?.previous;
        const pm = String(prev?.content_hash ?? "").match(/^sha256:([0-9a-f]+)$/);
        if (pm) superseded.set(pm[1].slice(0, 16), `${k} (replaced on ${ofm.approval?.at ?? "?"} by ${ofm.approval?.by ?? "?"}; the superseded approval was ${prev.by ?? "?"}'s on ${prev.at ?? "?"})`);
        if (ofm.superseded_approval != null)
          for (const m of JSON.stringify(ofm.superseded_approval).matchAll(/sha256:([0-9a-f]{8,64})/g))
            if (!superseded.has(m[1].slice(0, 16))) superseded.set(m[1].slice(0, 16), `${k} (recorded in its hand-written superseded_approval key)`);
      }
  for (const i of (fm.inputs || [])) {
    const m = String(i.hash ?? "").match(/^sha256:([0-9a-f]+)$/);
    if (m) current.add(m[1].slice(0, 16));
  }
  for (const h of new Set(citedHashes)) {
    const pre = h.slice(0, 16);
    if ([...current].some(c => c.startsWith(pre) || pre.startsWith(c))) continue;
    const sup = [...superseded.entries()].find(([c]) => c.startsWith(pre) || pre.startsWith(c));
    if (sup)
      warns.push(`body cites hash sha256:${h.slice(0, 12)}… which is a SUPERSEDED approval of ${sup[1]} — the text was written against a version that no longer stands; re-read it against the current approval and re-cite, or drop the hash`);
    else
      warns.push(`body cites hash sha256:${h.slice(0, 12)}… that matches NO current artifact and NO declared input — a prose hash nothing watches; declare it in inputs[] or drop it from the text`);
  }
}

function checkAnchors(ctx) {
  const { root, inst, arts, selfArt, p, body0, oks, warns } = ctx;
  // (b) A NAKED file:line anchor rots on any edit of the cited file and nothing
  // tells the citer — warned on LIVE lineage only (a snapshot is a record of a
  // moment; its anchors observe, they do not rot — but see below: snapshots
  // still get the fragment check, reported as OBSERVATION, because the
  // dossier's trust strip counts "anchors verified" and a number the machine
  // never checked would be the exact self-attestation this command exists to
  // kill; a FRESH snapshot whose fragment is not at the line is mis-transcribed
  // evidence, an OLD one is the drift the method would have watched — the
  // reader dates it, the machine only reports as-of-now). NAKED is the
  // operative word: the reverse's evidence discipline REQUIRES file:line
  // citations of code, and a guard that fires on the method's own prescribed
  // output is defect #3 reborn. The line is drawn by content, and CHECKED not
  // trusted: an anchor carrying the observed fragment in backticks on the same
  // line (`path:line` + `what was seen`) is re-read against the cited file —
  // fragment at the line = evidence proven, fragment elsewhere = the drift
  // caught and named, fragment gone = evidence rotted. Presence of backticks is
  // not a free pass (that is gameable); the machine checks the fragment, the
  // same "what a machine can check, a machine checks" the correction gate will
  // use.
  if (!(selfArt && p.endsWith(".md"))) return;
  const snap = selfArt.lineage === "snapshot";
  const TLD = /^(com|org|net|io|ai|dev|co|br)$/;
  const ANCHOR = /([\w./-]+\.([a-z]{1,4})):(\d{1,5})\b/g;
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const fileCache = new Map();
  const readLines = (fp) => { if (!fileCache.has(fp)) fileCache.set(fp, fs.readFileSync(fp, "utf-8").split("\n")); return fileCache.get(fp); };
  const resolveFile = (rel) => {
    for (const c of [path.join(path.dirname(p), rel), path.join(root, rel)])
      if (isFileSafe(c)) return c;
    return null;
  };
  const W = 2; // window around the cited line: tolerate small edits, catch real drift
  let naked = 0, proven = 0, drifted = 0, rotted = 0, unresolvable = 0;
  // A LINE NUMBER INTO A GOVERNED DOCUMENT (1.28.0) is a different animal
  // from a line number into code. The reverse's discipline — file:line
  // WITH the fragment — is for code, which changes when someone changes
  // it. A governed document's lines move on every edit AND on every
  // approval: the runtime itself grows the frontmatter (the record, the
  // envelope, the previous generation), shifting the whole body. Field
  // week: 40 citations displaced in one contract; a review's line column
  // wrong the moment the reviewed document was approved. The method's own
  // rule was already "cite the section by name"; nothing enforced it and
  // nothing resolved an id. Counted apart, named with the way out.
  const governed = new Set();
  for (const a2 of Object.values(arts))
    for (const f2 of findInstances(a2, root, inst, "*")) if (f2.endsWith(".md")) governed.add(path.resolve(f2));
  let docAnchors = 0, docMoved = 0, docExample = null;
  // THE FORM THE FIELD ACTUALLY WRITES (1.29.0). 1.28.0 counted
  // `file.md:834` and the project it was written for had none: its 165
  // line citations in one contract read `system design L834`, `ADR-0012
  // L140`, `FRD L412`. Written from a description, again, and silent on
  // the real document. An `Lnnn` token in a governed document's prose is
  // a line citation of some document; the machine cannot even re-read it
  // (no file, no fragment), which is one more reason it should be an id.
  let lRefs = 0, lExample = null, inFence = false;
  for (const line of body0.split("\n")) {
    if (/^\s*(?:>+\s*)?```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const prose = line.replace(/`[^`]*`/g, "");
    const n = (prose.match(/\bL\d{2,5}\b/g) || []).length;
    if (!n) continue;
    lRefs += n;
    lExample ??= (/(?:(?!L\d)[\p{L}][\p{L}0-9-]*(?: (?!L\d)[\p{L}][\p{L}-]*)? )?\bL\d{2,5}\b/u.exec(prose) || [""])[0].trim();
  }
  for (const line of body0.split("\n")) {
    const anchors = [...line.matchAll(ANCHOR)].filter(m => !TLD.test(m[2]));
    if (!anchors.length) continue;
    // backtick spans that are NOT themselves anchors = the observed fragments
    const frags = [...line.matchAll(/`([^`]+)`/g)].map(m => m[1])
      .filter(s => ![...s.matchAll(ANCHOR)].some(m => !TLD.test(m[2])));
    for (const a of anchors) {
      const file = resolveFile(a[1]);
      const isDoc = Boolean(file) && governed.has(path.resolve(file));
      if (isDoc) { docAnchors++; docExample ??= `${a[1]}:${a[3]}`; }
      if (!frags.length) { if (!isDoc) naked++; continue; }   // presence is required, but not enough
      if (!file) { unresolvable++; continue; }          // carries a fragment, cannot verify
      const srcLines = readLines(file), ln = +a[3];
      const win = norm(srcLines.slice(Math.max(0, ln - 1 - W), ln + W).join(" "));
      const whole = norm(srcLines.join(" "));
      let hit = false, near = false;
      for (const fr of frags) { const nf = norm(fr); if (!nf) continue; if (win.includes(nf)) { hit = true; break; } if (whole.includes(nf)) near = true; }
      if (isDoc) { if (!hit) docMoved++; continue; }     // reported once, below, with the way out — not as code drift
      if (hit) proven++; else if (near) drifted++; else rotted++;
    }
  }
  if (snap) {
    // Snapshot: OBSERVATION, never a warning and never a failure — the
    // record observed a moment; only the reader knows if this snapshot is
    // fresh (mismatch = mis-transcription) or old (mismatch = the drift
    // the method would have watched). The machine reports as-of-now so
    // the dossier's "anchors verified" is a checked number, not a claim.
    if (proven || drifted || rotted || unresolvable)
      oks.push(`snapshot evidence, as of NOW: ${proven} anchor(s) match the cited line, ${drifted} moved elsewhere in the file, ${rotted} no longer in the file, ${unresolvable} unresolvable path(s) — fresh snapshot ⇒ fix the transcription; old snapshot ⇒ drift since the record (expected; a new diagnosis measures it)`);
    if (docAnchors || lRefs)
      oks.push(`snapshot evidence: ${docAnchors + lRefs} reference(s) cite a governed document by LINE (e.g. ${docExample ?? lExample})` + (docMoved ? `, ${docMoved} no longer at that line` : "") + ` — observed, not warned: this record saw a moment. The next record cites the id or the §section; a governed document's lines move at every approval`);
  } else {
    if (docAnchors || lRefs)
      warns.push(`${docAnchors + lRefs} reference(s) cite a GOVERNED DOCUMENT by line number (e.g. ${docExample ?? lExample})` + (lRefs ? ` — ${lRefs} in the \`Lnnn\` form, which names no file the machine could re-read` : "") + (docMoved ? ` — ${docMoved} already point at the wrong line` : "") + `. A governed document's lines move on every edit AND on every approval (the approval record grows the frontmatter above the body): cite the id or the §section instead. \`docod.mjs where <ID>\` prints where an id lives now, and an id does not move`);
    if (proven) oks.push(`prose evidence: ${proven} file:line anchor(s) verified — the observed fragment is present at the cited line`);
    if (naked)
      warns.push(`body anchors ${naked} reference(s) by NAKED file:line (no observed fragment alongside) — a bare line anchor rots on any edit of the cited file and nothing tells the citer; cite the anchor WITH the observed fragment in backticks on the same line, or reference by section name and declare the source in inputs[]`);
    if (drifted)
      warns.push(`${drifted} file:line anchor(s) DRIFTED — the observed fragment is no longer at the cited line but still exists elsewhere in the cited file; the line moved, update the anchor`);
    if (rotted)
      warns.push(`${rotted} file:line anchor(s) carry an observed fragment that is GONE from the cited file — evidence rotted or was mis-transcribed; re-verify against the current code`);
    if (unresolvable)
      warns.push(`${unresolvable} file:line anchor(s) carry a fragment but the cited path could not be resolved to verify it — check the path is project-relative`);
  }
}

export { checkAdrLinks, checkSupersededKeyAndProseHashes, checkAnchors };
