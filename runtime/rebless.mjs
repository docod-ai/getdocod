import path from "node:path";
import { die, isFileSafe } from "./fs.mjs";
import { sha256Body, readFrontmatter, writeFrontmatter } from "./frontmatter.mjs";
import { loadModel, findInstances } from "./model.mjs";
import { buildApprovalRecord } from "./approval.mjs";

function cmdRebless(root, by, reason, yes, repin, only = []) {
  // The cascade-cost answer: a batched re-approval that shows its plan and
  // records its reason — never a silent rubber stamp. Born from a real case:
  // a product rename touched 361 prose points and invalidated 32 approvals.
  // Guards: --reason is MANDATORY and stored inside every re-approval (audit
  // shows it was a batch, and why); without --yes it only prints the plan;
  // input re-pins only for live-lineage inputs resolving to exactly one
  // current instance; snapshot/append-only/external inputs are never touched
  // (re-pinning a record would lie about what it analyzed).
  // --only <path> (repeatable) scopes the SWEEP. Field case: closing the
  // design body required sweeping the task files too, because rebless was
  // all-or-nothing — 128 re-pins, zero intellectual content, pure pointer
  // tax. Two semantics, both deliberate: the scope filters which FILES are
  // TOUCHED (re-approvals and re-pins), and CANNOT RESOLVE reports only
  // in-scope files — an out-of-scope orphan is the next sweep's problem, or
  // the --only did not free you from looking at what you scoped out. The plan
  // header names the scope live, and — the console scrolls away — each touched
  // approval PERSISTS `rebless_scope`, so the record itself, not just the
  // terminal, shows the sweep was partial and where its boundary was (the
  // bundle's own rule: announced in the console is not recorded on disk).
  if (!reason || !reason.trim()) die("rebless requires --reason: a batch re-approval without a recorded why IS the rubber stamp");
  const { inst, arts } = loadModel(root);
  const scope = only.map(o => path.normalize(String(o)).replace(/^\.\//, "").replace(/\/+$/, ""))
                    .filter(Boolean);
  const inScope = (rel) => !scope.length || scope.some(s => rel === s || rel.startsWith(s + path.sep));
  const plan = [], unresolved = [], seen = new Set();
  for (const [key, art] of Object.entries(arts)) {
    if (String(art.owner ?? "").startsWith("{")) continue;
    for (const f of findInstances(art, root, inst, "*")) {
      if (!f.endsWith(".md") || !isFileSafe(f)) continue;
      if (seen.has(f)) continue;
      seen.add(f);
      if (!inScope(path.relative(root, f))) continue;
      const [fm] = readFrontmatter(f);
      const invalid = fm.status === "approved" && fm.approval?.content_hash && fm.approval.content_hash !== sha256Body(f);
      const stale = [];
      if (repin && art.lineage !== "snapshot") for (const inp of fm.inputs || []) {
        if (inp.external) continue;
        if (inp.lineage === "snapshot") continue; // observed-at EDGE: re-pinning would lie about what was read
        const src = arts[inp.artifact];
        if (!src || src.append_only) continue;
        const cand = findInstances(src, root, inst, "*").filter(x => (x.endsWith(".md") || x.endsWith(".yaml")) && isFileSafe(x));
        if (cand.some(x => sha256Body(x) === inp.hash)) continue;
        // Eligibility is cardinality of RESOLUTION, not of type (found on day
        // one: adr has 11 instances, but the input's key names exactly one —
        // refusing an identified source is not honesty, it is a coarse guard).
        let tgt = null;
        if (cand.length === 1) tgt = cand[0];
        else if (inp.key) {
          // Normalize BOTH sides: extension off, path relative — keys are
          // written by agents as slugs OR paths, with or without .md (third
          // sub-edge: slash-keys came without extension and endsWith failed).
          // Fourth key shape found in the field: "project (docs/product/prd.md)"
          // — scope-prefixed with parentheses, written by agents. A trailing
          // parenthesized group that looks like a path IS the key; unwrap it
          // before normalizing (extension-strip and basename both choke on the
          // closing paren otherwise).
          let kraw = String(inp.key);
          const par = kraw.match(/\(([^()]+)\)\s*$/);
          if (par) kraw = par[1].trim();
          const strip = (q) => String(q).replace(/\.(md|yaml)$/, "").replace(/^\.\//, "");
          const kk = strip(kraw);
          const kb = path.basename(kk);
          const relOf = (x) => strip(path.relative(root, x));
          for (const test of [
            (x) => relOf(x) === kk,
            (x) => relOf(x).endsWith("/" + kk),
            (x) => path.basename(relOf(x)) === kb,
            (x) => path.basename(relOf(x)).startsWith(kb),
            (x) => path.basename(relOf(x)).includes(kb),
          ]) { const m = cand.filter(test); if (m.length === 1) { tgt = m[0]; break; } if (m.length > 1) break; }
        }
        if (tgt) stale.push([inp, tgt]);
        // "I don't know how to resolve this" is an ANSWER, never a silence.
        // Dropping the input here and later printing "nothing to rebless" let
        // a stale input walk out looking whole — a silent failure in the worst
        // direction a tool can fail. Record it; report it; exit non-zero.
        else unresolved.push({
          f, artifact: inp.artifact, key: inp.key ?? null,
          why: cand.length === 0 ? `no current instance of '${inp.artifact}' exists`
             : inp.key ? `key does not single out one of ${cand.length} candidate(s)`
             : `${cand.length} candidates and no key to tell them apart`,
        });
      }
      if (invalid || stale.length) plan.push({ f, fm, key, invalid, stale });
    }
  }
  const printUnresolved = () => {
    if (!unresolved.length) return;
    console.log(`\nCANNOT RESOLVE — ${unresolved.length} stale input(s) this tool will not guess at:`);
    for (const u of unresolved)
      console.log(`  ? ${path.relative(root, u.f)}: input '${u.artifact}'${u.key ? ` key '${u.key}'` : ""} — ${u.why}`);
    console.log("  Fix the input's key (or the missing source), or re-pin by hand — but know it is pending.");
  };
  if (!plan.length) {
    if (unresolved.length) {
      printUnresolved();
      console.log(`0 rebless-able; ${unresolved.length} unresolved. This is "I don't know how", NOT "nothing to do".`);
      return 1;
    }
    console.log(`nothing to rebless${scope.length ? ` within scope ${scope.join(", ")}` : ""} — no invalid approvals, no re-pinnable inputs`);
    return 0;
  }
  console.log(`REBLESS PLAN — reason: "${reason}"`);
  if (scope.length)
    console.log(`  scope: ${scope.join(", ")} — files outside the scope were NOT examined (partial sweep, on record)`);
  for (const p of plan) {
    const rel = path.relative(root, p.f);
    console.log(`  ${p.invalid ? "re-approve" : "          "}  ${rel}` + (p.stale.length ? `  (+${p.stale.length} input re-pin)` : ""));
    if (p.invalid) console.log(`     diff: git log -p --since="${p.fm.approval.at ?? ""}" -- ${rel}`);
  }
  printUnresolved();
  if (!yes) {
    console.log(`${plan.filter(p => p.invalid).length} re-approval(s), ${plan.reduce((n, p) => n + p.stale.length, 0)} input re-pin(s)` +
      (unresolved.length ? `, ${unresolved.length} UNRESOLVED (manual)` : "") + ".");
    console.log("This was the PLAN. Read the diffs, then run again with --yes to execute.");
    return unresolved.length ? 1 : 0;
  }
  for (const p of plan) {
    for (const [inp, srcFile] of p.stale) inp.hash = sha256Body(srcFile);
    if (p.invalid) {
      p.fm.approval = buildApprovalRecord(p.f, arts[p.key], {
        by, prevApproval: p.fm.approval,
        extra: { rebless_reason: reason, ...(scope.length ? { rebless_scope: scope } : {}) },
      });
    }
    writeFrontmatter(p.f, p.fm);
    console.log(`  ok ${path.relative(root, p.f)}`);
  }
  console.log(`rebless done by ${by} — the reason travels inside every approval it touched.` +
    (unresolved.length ? ` ${unresolved.length} input(s) remain UNRESOLVED (listed above).` : ""));
  return unresolved.length ? 1 : 0;
}

export { cmdRebless };
