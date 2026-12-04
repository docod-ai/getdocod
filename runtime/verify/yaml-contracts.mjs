import { yload } from "../frontmatter.mjs";
import { SEVERITIES, parseBandWhen } from "../observe.mjs";

function checkExternalQuestions(ctx) {
  const { selfKey, raw, oks, warns, fails } = ctx;
  // THE QUEUE CHECKS — external-questions only. Born from a field loss
  // (2026-08-14): three parallel writers rewrote the whole file, the YAML
  // stopped parsing, and eight entries vanished while this command still
  // said "YAML parses ✓" — two checks total, both green over the wreck.
  // The queue's entry_schema declares sequential ids, which makes loss
  // COMPUTABLE: an append-only entry never leaves the file, so a hole in
  // the sequence IS a lost (or never-recorded) entry. Checked PER PREFIX
  // FAMILY, not per canonical grammar: the field file carries two id
  // families (EQ-nn canonical, EXT-nnn grandfathered — renumbering would
  // break the documents that cite them), and the lost eight were EXT-nnn.
  // A check keyed to EQ-nn alone would have passed green over exactly the
  // entries the field lost — the false-green this whole check exists to kill.
  if (selfKey !== "external-questions") return;
  let qs = null;
  try { qs = yload(raw); } catch { /* the parse failure is already a fail above */ }
  if (!Array.isArray(qs)) return;
  const ids = qs.map((q) => String(q?.id ?? ""));
  // global uniqueness — two writers colliding leaves duplicates
  const count = new Map();
  for (const v of ids) if (v) count.set(v, (count.get(v) ?? 0) + 1);
  const dups = [...count].filter(([, n]) => n > 1);
  if (dups.length) fails.push(`duplicate id(s): ${dups.map(([v, n]) => `${v} ×${n}`).join(", ")} — two writers collided, or an entry was pasted twice`);
  else oks.push(`${qs.length} entr${qs.length === 1 ? "y" : "ies"}, ids unique`);
  // per-family sequence
  const fams = new Map();
  for (const v of ids) {
    const m = /^([A-Za-z]+)-(\d+)$/.exec(v);
    if (m) {
      const k = m[1];
      if (!fams.has(k)) fams.set(k, { nums: [], width: 0 });
      const fam = fams.get(k);
      fam.nums.push(parseInt(m[2], 10));
      fam.width = Math.max(fam.width, m[2].length);
    } else if (v) warns.push(`id '${v}' matches no <PREFIX>-<number> family — the sequence check cannot watch it`);
  }
  for (const [famK, fam] of [...fams].sort()) {
    const uniq = [...new Set(fam.nums)].sort((a, b) => a - b);
    const label = (n) => `${famK}-${String(n).padStart(fam.width, "0")}`;
    const missing = [];
    for (let n = uniq[0]; n <= uniq[uniq.length - 1]; n++) if (!uniq.includes(n)) missing.push(n);
    if (missing.length)
      fails.push(`sequence gap in the ${famK} family: missing ${missing.map(label).join(", ")} — an entry was lost or never recorded (append-only entries never leave the file)`);
    else oks.push(`${famK} family sequential: ${label(uniq[0])}–${label(uniq[uniq.length - 1])}, no gaps`);
    if (uniq[0] > 1)
      warns.push(`${famK} family starts at ${label(uniq[0])} — entries below it may have been lost before this file's history, or numbering started high; check the documents that cite ${famK}- ids`);
  }
  // entry shape — the current schema, with the field's legacy names read
  // via alias and NEVER failed: those are precisely the restored entries,
  // and a false positive on them trains the reader to skip this section.
  const ALIAS = { raised_by: "asked_by", blocks: "blocking" };
  let legacy = 0;
  qs.forEach((q, i) => {
    const idv = ids[i] || `entry #${i + 1}`;
    const st = q?.state ?? "open";
    if (!["open", "answered"].includes(st)) fails.push(`${idv}: state '${st}' not in open|answered`);
    const has = (k) => q?.[k] != null || Object.entries(ALIAS).some(([lk, nk]) => nk === k && q?.[lk] != null);
    if (Object.keys(ALIAS).some((lk) => q?.[lk] != null)) legacy++;
    if (!has("question")) warns.push(`${idv}: no question text`);
    if (st === "open" && !has("owner")) warns.push(`${idv}: open with no owner — nobody to chase`);
    if (st === "answered" && q?.answer == null) warns.push(`${idv}: answered with no recorded answer — the record is the point`);
  });
  if (legacy)
    warns.push(`${legacy} entr${legacy === 1 ? "y has" : "ies have"} legacy field names (raised_by/blocks — a pre-1.13.0 field grammar): read via alias, never rewritten (renaming grandfathered entries breaks traceability)`);
}

function checkBands(ctx) {
  const { selfKey, raw, oks, warns, fails } = ctx;
  // THE BANDS CHECKS (1.16.0) — the observe contract must parse BEFORE the
  // day it is needed: a band that does not parse at observe time is a
  // detection hole discovered during the incident. Same tiering discipline
  // as everywhere: config that cannot work fails; config that smells warns.
  if (selfKey !== "bands") return;
  let bd = null;
  try { bd = yload(raw); } catch { /* the parse failure is already a fail above */ }
  if (bd && !Array.isArray(bd.metrics)) fails.push("no 'metrics:' list — the bands contract is metrics: [{key, bands: [...]}] (spec/artifacts.yaml § bands)");
  if (bd && Array.isArray(bd.metrics)) {
    const seen = new Set();
    let nb = 0;
    bd.metrics.forEach((m, i) => {
      const key = String(m?.key ?? "");
      if (!key) { fails.push(`metric #${i + 1} has no 'key'`); return; }
      if (seen.has(key)) fails.push(`metric key '${key}' declared twice — the second silently shadows nothing; it confuses everything`);
      seen.add(key);
      const bands = Array.isArray(m?.bands) ? m.bands : null;
      if (!bands || !bands.length) { fails.push(`${key}: no bands — a metric with no band is telemetry; telemetry lives in the slos`); return; }
      let usesSigma = false;
      for (const b of bands) {
        nb++;
        const w = parseBandWhen(b?.when);
        if (!w) fails.push(`${key}: band '${b?.when}' does not parse — grammar is (over|under) <number>[sigma]`);
        else if (w.sigma) usesSigma = true;
        const sev = String(b?.severity ?? "");
        if (!SEVERITIES.includes(sev)) fails.push(`${key}: band severity '${sev}' not in ${SEVERITIES.join("|")} — canonical keys, never translated`);
      }
      if (usesSigma && !(m?.baseline?.window_days > 0))
        fails.push(`${key}: sigma band without a positive baseline.window_days — a rolling baseline needs a declared window`);
      if (m?.max_age_days != null && !(m.max_age_days > 0))
        warns.push(`${key}: max_age_days is not a positive number — the observing-blind guard will not arm`);
    });
    if (!fails.some((f) => f.includes("band") || f.includes("metric")))
      oks.push(`${bd.metrics.length} metric(s), ${nb} band(s): keys unique, grammar parses, severities canonical`);
  }
}

function checkEvals(ctx) {
  const { selfKey, body0, oks, warns, fails } = ctx;
  // THE EVALS CHECKS (1.17.0) — the suite's ids are the contract: a case
  // never vanishes (a retired one keeps its heading, marked `retired:`), so
  // a hole in the EV sequence IS a silent deletion — the same computability
  // the queue taught in 1.13.0. The three case labels are method vocabulary;
  // their content speaks the instance's language, so only the LABELS are
  // watched — matching translated content would false-fail (the section-name
  // lesson).
  if (selfKey !== "evals") return;
  const heads = [...body0.matchAll(/^### +EV-(\d+)\b.*$/gm)];
  if (heads.length) {
    const nums = heads.map((h) => parseInt(h[1], 10));
    const width = Math.max(...heads.map((h) => h[1].length));
    const label = (x) => "EV-" + String(x).padStart(width, "0");
    const dup = nums.filter((v, i) => nums.indexOf(v) !== i);
    if (dup.length) fails.push(`duplicate case id(s): ${[...new Set(dup)].map(label).join(", ")} — two cases answering one id judges neither`);
    const uniq = [...new Set(nums)].sort((a, b) => a - b);
    const missing = [];
    for (let x = uniq[0]; x <= uniq[uniq.length - 1]; x++) if (!uniq.includes(x)) missing.push(x);
    if (missing.length) fails.push(`hole in the EV sequence: missing ${missing.map(label).join(", ")} — a case never vanishes; a retired one keeps its heading marked \`retired:\``);
    if (!dup.length && !missing.length) oks.push(`${heads.length} case(s), EV ids unique and gapless (${label(uniq[0])}–${label(uniq[uniq.length - 1])})`);
    // per-case labeled lines: the block runs to the next ### or section
    const blocks = body0.split(/^### /m).slice(1);
    let retired = 0;
    for (const b of blocks) {
      const m = /^EV-(\d+)\b/.exec(b);
      if (!m) continue;
      const idv = label(parseInt(m[1], 10));
      if (/^retired:/m.test(b)) { retired++; continue; }
      for (const lbl of ["Task:", "Acceptance:", "Origin:"])
        if (!b.includes(lbl)) warns.push(`${idv}: no \`${lbl}\` line — the label is method vocabulary (content localizes; labels do not)`);
    }
    if (retired) oks.push(`${retired} retired case(s) — heading kept, id preserved`);
  } else if (body0.trim()) warns.push("no `### EV-nn` case headings found — the suite's case convention is in artifacts.yaml § evals");
}

export { checkExternalQuestions, checkBands, checkEvals };
