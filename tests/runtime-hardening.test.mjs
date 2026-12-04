import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const INSTALL = path.join(ROOT, "install.sh");

function mkProj(adapter = "agents-1") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-hardening-"));
  execFileSync("bash", [INSTALL, dir, "--adapter", adapter], { stdio: "pipe" });
  return dir;
}

function runDocod(cwd, args, opts = {}) {
  const r = spawnSync(process.execPath, [".docod/docod.mjs", ...args], {
    cwd,
    encoding: "utf-8",
    ...opts,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", out: (r.stdout || "") + (r.stderr || "") };
}

function writeFile(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

const VALID_PRD = `---
status: review
---
# PRD

## Overview
x
## Objectives & KPIs
x
## User Stories
x
## Key features
x
## Success Criteria
x
## User experience
x
## High-level technical constraints
x
## Risks & Mitigations
x
## Scope
x
`;

/* ============================================================================
 * 1. REGRESSION TESTS — EVERY ONE FAILED ON v1.29.1 (11e4ecb)
 * ==========================================================================*/

test("regression #1: approve --expect without a value refuses instead of silently approving", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    const r = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--expect"]);
    assert.notEqual(r.status, 0, `expected non-zero exit when --expect has no value; got:\n${r.out}`);
    assert.match(fs.readFileSync(f, "utf-8"), /^status: review$/m, "file must not be stamped approved");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #2: rebless preserves approval.envelope so approve --correction still works afterward", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    fs.writeFileSync(f, fs.readFileSync(f, "utf-8").replace("## Overview\nx", "## Overview\nMinor note."));
    const rb = runDocod(dir, ["rebless", "--by", "owner", "--reason", "bulk rename", "--yes"]);
    assert.equal(rb.status, 0, rb.out);
    assert.match(fs.readFileSync(f, "utf-8"), /^\s+envelope:/m, "rebless must keep approval.envelope");
    fs.writeFileSync(f, fs.readFileSync(f, "utf-8").replace("## Overview\nMinor note.", "## Overview\nTypo fix."));
    const cor = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--correction", "--reason", "typo"]);
    assert.equal(cor.status, 0, `expected --correction to work after rebless; got:\n${cor.out}`);
    assert.match(cor.out, /corrected & re-approved/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #3a: observe rejects invalid collected_at instead of bypassing max_age_days with NaN", () => {
  const dir = mkProj();
  try {
    writeFile(dir, "docs/ops/bands.yaml", `metrics:
  - key: error_rate
    max_age_days: 7
    bands:
      - when: over 0.05
        severity: critical
`);
    writeFile(dir, "docs/ops/metrics/2026-08-06.yaml", `collected_at: not-a-date
metrics:
  error_rate: 0.01
`);
    const r = runDocod(dir, ["observe"]);
    assert.notEqual(r.status, 0, `expected non-zero exit on invalid collected_at; got:\n${r.out}`);
    assert.doesNotMatch(r.out, /NaNd ago/, "must never print NaNd ago");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #3b: observe rejects YAML .nan and .inf metric values instead of passing within band", () => {
  const dir = mkProj();
  try {
    const today = new Date().toISOString().slice(0, 10);
    writeFile(dir, "docs/ops/bands.yaml", `metrics:
  - key: error_rate
    max_age_days: 7
    bands:
      - when: over 0.05
        severity: critical
  - key: latency_p95
    max_age_days: 7
    bands:
      - when: over 500
        severity: high
`);
    writeFile(dir, `docs/ops/metrics/${today}.yaml`, `collected_at: ${today}
metrics:
  error_rate: .nan
  latency_p95: .inf
`);
    const r = runDocod(dir, ["observe"]);
    assert.notEqual(r.status, 0, `expected non-zero exit on .nan/.inf; got:\n${r.out}`);
    assert.doesNotMatch(r.out, /✓ error_rate = NaN/, "NaN must never pass within a band");
    assert.match(r.out, /error_rate/);
    assert.match(r.out, /latency_p95/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #3c: observe sorts snapshots by epoch instant across timezones and never prints negative age", () => {
  const dir = mkProj();
  try {
    // 10:00+02:00 is 08:00Z (OLDER), while 09:00Z is 09:00Z (NEWER) even though
    // "09:00:00Z" < "10:00:00+02:00" lexicographically.
    const future = new Date(Date.now() + 3 * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");
    const d = new Date(Date.now() - 2 * 3600e3);
    const day = d.toISOString().slice(0, 10);
    writeFile(dir, "docs/ops/bands.yaml", `metrics:
  - key: err
    max_age_days: 2
    bands:
      - when: over 5
        severity: high
`);
    writeFile(dir, `docs/ops/metrics/${day}-older-tz.yaml`, `collected_at: "${day}T10:00:00+02:00"\nmetrics:\n  err: 99\n`);
    writeFile(dir, `docs/ops/metrics/${day}-newer-utc.yaml`, `collected_at: "${day}T09:00:00Z"\nmetrics:\n  err: 1\n`);
    const r = runDocod(dir, ["observe"]);
    assert.equal(r.status, 0, `expected 09:00Z (err=1) to beat 10:00+02:00=08:00Z (err=99):\n${r.out}`);
    assert.match(r.out, /err = 1 within/);

    // A snapshot a few hours ahead of UTC now must show 0d ago, never -1d ago
    writeFile(dir, `docs/ops/metrics/future-same-day.yaml`, `collected_at: "${future}"\nmetrics:\n  err: 1\n`);
    const r2 = runDocod(dir, ["observe"]);
    assert.equal(r2.status, 0, r2.out);
    assert.doesNotMatch(r2.out, /-\d+d ago/, `must not print negative age:\n${r2.out}`);
    assert.match(r2.out, /0d ago/);

    // A snapshot more than 1 day in the future (e.g. wrong year) must NOT hide as 0d ago
    const nextYear = new Date(Date.now() + 365 * 86400e3).toISOString().slice(0, 10);
    writeFile(dir, `docs/ops/metrics/future-next-year.yaml`, `collected_at: "${nextYear}"\nmetrics:\n  err: 1\n`);
    const r3 = runDocod(dir, ["observe"]);
    assert.notEqual(r3.status, 0, `1-year-ahead snapshot must fail observe:\n${r3.out}`);
    assert.match(r3.out, /IN THE FUTURE/, `must announce future date:\n${r3.out}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #5: report-template.html blocks javascript: URLs and preserves inline code spans", () => {
  const tpl = fs.readFileSync(path.join(ROOT, "report-template.html"), "utf-8");
  const m = tpl.match(/function esc\(s\)\{[\s\S]*?function inline\(s\)\{[\s\S]*?\n\}/);
  assert.ok(m, "esc() and inline() must exist in report-template.html");
  const fn = new Function(`${m[0]}; return { esc, inline };`)();
  const xss = fn.inline(fn.esc("[click me](javascript:alert(1))"));
  assert.doesNotMatch(xss, /href="javascript:/i, `XSS link survived: ${xss}`);
  const dataUri = fn.inline(fn.esc("[x](data:text/html,<script>alert(1)</script>)"));
  assert.doesNotMatch(dataUri, /href="data:/i, `data: link survived: ${dataUri}`);
  const safe = fn.inline(fn.esc("[doc](https://docod.ai)"));
  assert.match(safe, /href="https:\/\/docod\.ai"/, "https links must still render");
  const rel = fn.inline(fn.esc("[prd](docs/product/prd.md#scope)"));
  assert.match(rel, /href="docs\/product\/prd\.md#scope"/, "relative links must still render");
  const code = fn.inline(fn.esc("use `a *b* [c](https://x.test)` here"));
  assert.match(code, /<code>a \*b\* \[c\]\(https:\/\/x\.test\)<\/code>/, `inline code was mangled: ${code}`);
});

test("regression #6: boolean flag before positional arg does not swallow the positional argument", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    fs.writeFileSync(f, fs.readFileSync(f, "utf-8").replace("## Overview\nx", "## Overview\nTypo fix."));
    const r = runDocod(dir, ["approve", "--correction", "docs/product/prd.md", "--by", "owner", "--reason", "typo"]);
    assert.equal(r.status, 0, `expected boolean flag before file to work; got:\n${r.out}`);
    assert.match(r.out, /corrected & re-approved/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #7: report matches status on approved_with_comments verdicts in possibleActions", () => {
  const dir = mkProj();
  try {
    writeFile(dir, "docs/product/frd.md", `---
status: review
---
# FRD
## Purpose
x
## Scope
x
## Functional Requirements
> **RF-001 — A**
> **Acceptance criteria:**
> - **normal:** ok
> **Provenance:** user-supplied
## Non-Functional
x
## Gaps
x
## Glossary
x
`);
    assert.equal(runDocod(dir, ["approve", "docs/product/frd.md", "--by", "owner"]).status, 0);
    writeFile(dir, "docs/quality/design-review/system-design-2026-01-01.md", `---
status: review
verdict: approved_with_comments
---
# Design Review
## Verdict
ok with comments
`);
    const st = runDocod(dir, ["status"]);
    assert.equal(st.status, 0, st.out);
    assert.match(st.out, /DECLARED DEBT — 1 standing 'approved_with_comments' verdict/);
    const rep = runDocod(dir, ["report"]);
    assert.equal(rep.status, 0, rep.out);
    const html = fs.readFileSync(path.join(dir, ".docod", "report.html"), "utf-8");
    const match = html.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(match, "report.html must contain embedded JSON");
    const data = JSON.parse(match[1]);
    const item = data.possible.find((p) => p.label.startsWith("task-extraction.extract_tasks"));
    assert.ok(item, "extract_tasks must be in report.possible");
    assert.equal(item.label, "task-extraction.extract_tasks",
      `report must match status when design-review is approved_with_comments; got: ${item.label}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #9a: approve --correction refuses a document in status: draft even with an old approval block", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    // Edit an UNPROTECTED section (#1 Overview) so v1.29.1 would actually
    // accept the --correction and stamp a draft approved.
    const raw = fs.readFileSync(f, "utf-8")
      .replace(/^status: approved$/m, "status: draft")
      .replace("## Overview\nx", "## Overview\nDraft edit.");
    fs.writeFileSync(f, raw);
    const r = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--correction", "--reason", "sneak"]);
    assert.notEqual(r.status, 0, `expected --correction on draft to refuse; got:\n${r.out}`);
    assert.match(r.out, /draft/i);
    assert.match(fs.readFileSync(f, "utf-8"), /^status: draft$/m);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #9b: approve --impact clears stale impact_waived (and vice versa)", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    writeFile(dir, "docs/quality/impact/2026-01-01-prd.md", "---\nstatus: review\n---\n# Impact\n");
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    fs.appendFileSync(f, "\nFirst change.\n");
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--no-impact", "minor"]).status, 0);
    assert.match(fs.readFileSync(f, "utf-8"), /^impact_waived:/m);
    fs.appendFileSync(f, "\nSecond change.\n");
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--impact", "docs/quality/impact/2026-01-01-prd.md"]).status, 0);
    const after = fs.readFileSync(f, "utf-8");
    assert.match(after, /^impact: docs\/quality\/impact\/2026-01-01-prd\.md$/m);
    assert.doesNotMatch(after, /^impact_waived:/m, "stale impact_waived must be cleared when --impact is supplied");
    const st = runDocod(dir, ["status"]);
    assert.doesNotMatch(st.out, /\[impact waived\]/, "EXCEPTION STREAM must not report cleared impact_waived");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #10: broken symlink in docs/ does not crash status, verify, rebless, or report", () => {
  const dir = mkProj();
  try {
    writeFile(dir, "docs/product/prd.md", VALID_PRD);
    fs.mkdirSync(path.join(dir, "docs/design"), { recursive: true });
    fs.symlinkSync("/nonexistent/target/system-design.md", path.join(dir, "docs/design/system-design.md"));
    fs.mkdirSync(path.join(dir, "docs/workstreams"), { recursive: true });
    fs.symlinkSync("/nonexistent/target/ws-broken", path.join(dir, "docs/workstreams/broken-ws"));
    assert.equal(runDocod(dir, ["status"]).status, 0);
    assert.equal(runDocod(dir, ["report"]).status, 0);
    assert.equal(runDocod(dir, ["rebless", "--by", "owner", "--reason", "check", "--repin-inputs"]).status, 0);
    assert.equal(runDocod(dir, ["verify", "docs/product/prd.md"]).status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression #13: verify fails on unclosed frontmatter (--- opened without closing ---)", () => {
  const dir = mkProj();
  try {
    writeFile(dir, "docs/product/prd.md", "---\nstatus: review\ntitle: unclosed\n");
    const r = runDocod(dir, ["verify", "docs/product/prd.md"]);
    assert.notEqual(r.status, 0, `expected verify to fail on unclosed frontmatter; got:\n${r.out}`);
    assert.match(r.out, /never closed|unclosed/i);
    assert.doesNotMatch(r.out, /✓ frontmatter parses/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression: docod.mjs can be imported as an ESM module without triggering process.exit", async () => {
  const mod = await import(path.join(ROOT, "docod.mjs"));
  assert.equal(typeof mod.fmClose, "function");
  assert.equal(typeof mod.parseBandWhen, "function");
  assert.equal(typeof mod.buildApprovalRecord, "function");
  assert.equal(typeof mod.parseCli, "function");
  assert.equal(typeof mod.main, "function");
});

/* ============================================================================
 * 2. UNIT & HARDENING INVARIANT TESTS (NEW IN 1.29.2)
 * ==========================================================================*/

test("unit: atomicWriteFileSync preserves symlinks and file permission bits (0600)", () => {
  const dir = mkProj();
  try {
    const real = writeFile(dir, "real-prd.md", VALID_PRD);
    fs.chmodSync(real, 0o600);
    fs.mkdirSync(path.join(dir, "docs/product"), { recursive: true });
    const link = path.join(dir, "docs/product/prd.md");
    fs.symlinkSync(real, link);

    const r = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "symlink must remain a symlink after approve");
    assert.match(fs.readFileSync(real, "utf-8"), /^status: approved$/m, "real target must receive approval");
    assert.equal(fs.statSync(real).mode & 0o777, 0o600, "file mode 0600 must be preserved across atomic write");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("unit: parseCli accepts dash-prefixed values, rejects unknown/missing flags, and handles prototype keys", () => {
  const dir = mkProj();
  try {
    const f = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    fs.writeFileSync(f, fs.readFileSync(f, "utf-8").replace("## Overview\nx", "## Overview\nAmended."));
    const r1 = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--no-impact", "- só typo"]);
    assert.equal(r1.status, 0, `dash-prefixed --no-impact must work:\n${r1.out}`);
    assert.match(fs.readFileSync(f, "utf-8"), /impact_waived: ['"]?- só typo['"]?/);

    fs.writeFileSync(f, fs.readFileSync(f, "utf-8").replace("## Overview\nAmended.", "## Overview\nAmended 2."));
    const r2 = runDocod(dir, ["rebless", "--by", "owner", "--reason", "- corrige typo", "--yes"]);
    assert.equal(r2.status, 0, `dash-prefixed --reason must work:\n${r2.out}`);
    assert.match(fs.readFileSync(f, "utf-8"), /rebless_reason: ['"]?- corrige typo['"]?/);

    // Missing value followed by another known flag must STILL be refused
    const r3 = runDocod(dir, ["approve", "docs/product/prd.md", "--expect", "--by", "owner"]);
    assert.notEqual(r3.status, 0, "--expect followed immediately by --by must fail");

    // Non-free-text flags (like --by) must NOT swallow a misspelled flag as their value
    const rBy = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "--corection"]);
    assert.notEqual(rBy.status, 0, "--by --corection must be refused, never stamped as approver");
    assert.doesNotMatch(rBy.out, /approved by --corection/);

    // Prototype keys as command names print command usage, never an internal parser error
    for (const badCmd of ["constructor", "toString", "__proto__"]) {
      const r4 = runDocod(dir, [badCmd]);
      assert.notEqual(r4.status, 0);
      assert.match(r4.out, /^commands:/, `command '${badCmd}' should show usage list, got:\n${r4.out}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("unit: withQueueLock releases lockfile on thrown exception and on process.exit", async () => {
  const { withQueueLock } = await import(path.join(ROOT, "docod.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-lock-"));
  const target = path.join(dir, "queue.yaml");
  const lock = target + ".lock";
  try {
    assert.throws(() => withQueueLock(target, () => {
      assert.ok(fs.existsSync(lock), "lockfile must exist while held");
      throw new Error("boom");
    }), /boom/);
    assert.ok(!fs.existsSync(lock), "lockfile must be removed after thrown error");

    const r = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       import { withQueueLock } from ${JSON.stringify(path.join(ROOT, "docod.mjs"))};
       withQueueLock(${JSON.stringify(target)}, () => {
         if (!fs.existsSync(${JSON.stringify(lock)})) process.exit(2);
         process.exit(1);
       });`,
    ], { encoding: "utf-8" });
    assert.equal(r.status, 1);
    assert.ok(!fs.existsSync(lock), "lockfile must be removed when critical section calls process.exit");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("unit: fmClose ignores comment rules (---) inside frontmatter and handles CRLF", async () => {
  const { fmClose } = await import(path.join(ROOT, "docod.mjs"));
  const unix = "---\n# ---------\nstatus: review\n---\n# Body\n";
  const i1 = fmClose(unix);
  assert.equal(unix.slice(i1, i1 + 3), "---");
  assert.match(unix.slice(3, i1), /status: review/);

  const crlf = "---\r\n# ---\r\nstatus: review\r\n---\r\n# Body\r\n";
  const i2 = fmClose(crlf);
  assert.equal(crlf.slice(i2, i2 + 3), "---");
  assert.match(crlf.slice(3, i2), /status: review/);

  assert.equal(fmClose("---\nstatus: review\n"), -1);
});

test("unit: parseBandWhen, recordSeq, taskSeq, parseCli", async () => {
  const { parseBandWhen, recordSeq, taskSeq, parseCli } = await import(path.join(ROOT, "docod.mjs"));
  assert.deepEqual(parseBandWhen("over 2.5sigma"), { dir: "over", n: 2.5, sigma: true });
  assert.deepEqual(parseBandWhen("under 99.5"), { dir: "under", n: 99.5, sigma: false });
  assert.equal(parseBandWhen("above 10"), null);

  assert.equal(recordSeq("evidencias", "tasks/evidencias-1.0.md"), 1);
  assert.equal(recordSeq("qa", "tasks/qa-0003.md"), 3);
  assert.equal(recordSeq("qa", "tasks/qa-report.md"), null);
  assert.equal(taskSeq("tasks/0003_task.md"), 3);
  assert.equal(taskSeq("tasks/1_task.md"), 1);

  const parsed = parseCli("rebless", ["--by=owner", "--reason", "- rename", "--only", "docs/a.md", "--only", "docs/b.md", "--yes", "--repin-inputs"]);
  assert.equal(parsed.values.by, "owner");
  assert.equal(parsed.values.reason, "- rename");
  assert.deepEqual(parsed.values.only, ["docs/a.md", "docs/b.md"]);
  assert.equal(parsed.values.yes, true);
  assert.equal(parsed.values["repin-inputs"], true);
});

/* ============================================================================
 * 3. CHARACTERIZATION TESTS — PRESERVED BEHAVIOR (MUST PASS ON v1.29.1 TOO)
 * ==========================================================================*/

test("characterization: observe fixed bands, rolling sigma baseline, stale snapshot, and --record", () => {
  const dir = mkProj();
  try {
    const day = (offset) => new Date(Date.now() - offset * 86400e3).toISOString().slice(0, 10);
    writeFile(dir, "docs/ops/bands.yaml", `metrics:
  - key: p95_ms
    max_age_days: 3
    baseline:
      window_days: 30
    bands:
      - when: over 2sigma
        severity: high
      - when: over 500
        severity: critical
`);
    // 5 historical snapshots around 100ms + today at 600ms (violates both 2sigma and 500)
    [6, 5, 4, 3, 2].forEach((d, idx) => {
      writeFile(dir, `docs/ops/metrics/${day(d)}.yaml`, `collected_at: ${day(d)}\nmetrics:\n  p95_ms: ${98 + idx}\n`);
    });
    writeFile(dir, `docs/ops/metrics/${day(0)}.yaml`, `collected_at: ${day(0)}\nmetrics:\n  p95_ms: 600\n`);

    const r = runDocod(dir, ["observe", "--record"]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /violates 'over 2sigma'/);
    assert.match(r.out, /violates 'over 500'/);
    assert.match(r.out, /observation recorded \(draft\)/);
    const obsPath = path.join(dir, `docs/ops/observations/${day(0)}-p95-ms.md`);
    assert.ok(fs.existsSync(obsPath), "observation draft should be written");
    // Duplicate same-day --record must refuse instead of overwriting
    const dup = runDocod(dir, ["observe", "--record"]);
    assert.notEqual(dup.status, 0);
    assert.match(dup.out, /already exists/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("characterization: question add/answer preserves YAML comments and refuses corrupted queue", () => {
  const dir = mkProj();
  try {
    const q1 = runDocod(dir, ["question", "add", "--question", "Retention policy?", "--owner", "legal", "--asked-by", "data-design", "--blocking", "data-design"]);
    assert.equal(q1.status, 0, q1.out);
    assert.match(q1.out, /EQ-01 appended/);
    const qFile = path.join(dir, "docs/decisions/external-questions.yaml");
    fs.appendFileSync(qFile, "\n# forensic note preserved across answer\n");
    const q2 = runDocod(dir, ["question", "add", "--question", "Webhook secret?", "--owner", "partner", "--asked-by", "api-contract"]);
    assert.equal(q2.status, 0, q2.out);
    assert.match(q2.out, /EQ-02 appended/);

    const ans = runDocod(dir, ["question", "answer", "EQ-01", "--by", "dpo", "--answer", "5 years"]);
    assert.equal(ans.status, 0, ans.out);
    const raw = fs.readFileSync(qFile, "utf-8");
    assert.match(raw, /# forensic note preserved across answer/, "surgical answer edit must preserve comments");
    assert.match(raw, /state: answered/);
    assert.equal(runDocod(dir, ["verify", "docs/decisions/external-questions.yaml"]).status, 0);

    // Re-answering refuses
    assert.notEqual(runDocod(dir, ["question", "answer", "EQ-01", "--by", "dpo", "--answer", "changed"]).status, 0);

    // Corrupted queue refuses append
    fs.appendFileSync(qFile, "\n  - broken: [\n");
    const bad = runDocod(dir, ["question", "add", "--question", "x", "--owner", "y", "--asked-by", "prd"]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.out, /DOES NOT PARSE/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("characterization: ws lifecycle (add, list, done, abandon)", () => {
  const dir = mkProj();
  try {
    assert.notEqual(runDocod(dir, ["ws", "add", "billing"]).status, 0, "ws add requires --reason");
    assert.equal(runDocod(dir, ["ws", "add", "billing", "--reason", "existing fix tasks"]).status, 0);
    const list = runDocod(dir, ["ws", "list"]);
    assert.equal(list.status, 0);
    assert.match(list.out, /billing\s+active/);
    assert.notEqual(runDocod(dir, ["ws", "abandon", "billing"]).status, 0, "ws abandon requires --reason");
    assert.equal(runDocod(dir, ["ws", "abandon", "billing", "--reason", "superseded"]).status, 0);
    assert.match(runDocod(dir, ["ws", "list"]).out, /billing\s+abandoned/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("characterization: approve --correction enforces envelope and repins live downstream inputs", () => {
  const dir = mkProj();
  try {
    const prd = writeFile(dir, "docs/product/prd.md", VALID_PRD);
    assert.equal(runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner"]).status, 0);
    const h1 = runDocod(dir, ["verify", "docs/product/prd.md"]).out;
    const prdHash = fs.readFileSync(prd, "utf-8").match(/content_hash: (sha256:[0-9a-f]+)/)[1];
    assert.ok(h1.includes("VERIFY OK"));

    const frd = writeFile(dir, "docs/product/frd.md", `---
status: review
inputs:
  - artifact: prd
    key: docs/product/prd.md
    hash: ${prdHash}
---
# FRD
## Purpose
x
## Scope
x
## Functional Requirements
> **RF-001 — A**
> **Acceptance criteria:**
> - **normal:** ok
> **Provenance:** user-supplied
## Non-Functional
x
## Gaps
x
## Glossary
x
`);
    assert.equal(runDocod(dir, ["approve", "docs/product/frd.md", "--by", "owner"]).status, 0);

    // Edit protected spine section (#2 Objectives & KPIs) -> must REFUSE --correction
    const brokenPrd = fs.readFileSync(prd, "utf-8").replace("## Objectives & KPIs\nx", "## Objectives & KPIs\np95 < 300ms");
    fs.writeFileSync(prd, brokenPrd);
    const ref = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--correction", "--reason", "changed target"]);
    assert.notEqual(ref.status, 0);
    assert.match(ref.out, /protected section 2/i);

    // Restore spine and edit unprotected section (#1 Overview) -> succeeds and repins FRD
    const okPrd = brokenPrd
      .replace("## Objectives & KPIs\np95 < 300ms", "## Objectives & KPIs\nx")
      .replace("## Overview\nx", "## Overview\nClarified wording.");
    fs.writeFileSync(prd, okPrd);
    const ok = runDocod(dir, ["approve", "docs/product/prd.md", "--by", "owner", "--correction", "--reason", "wording"]);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /re-pinned docs\/product\/frd\.md/);
    assert.equal(runDocod(dir, ["verify", "docs/product/frd.md"]).status, 0, "downstream FRD should remain valid after repin");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("characterization: verify checks evals, bands, enforced_by, and traceability invariant", () => {
  const dir = mkProj();
  try {
    // Evals with 3 required sections and a retired case passes
    writeFile(dir, "docs/quality/evals.md", `---
status: review
---
# Evals
## Scope
x
## Cases
### EV-01 — first
Task: do A
Acceptance: ok
Origin: ADR-0001
### EV-03 — gap
Task: do C
Acceptance: ok
Origin: ADR-0001
### EV-02 — retired
retired: superseded
## Coverage & Gaps
x
`);
    assert.equal(runDocod(dir, ["verify", "docs/quality/evals.md"]).status, 0);

    // ADR enforced_by pointing to retired EV-02 fails
    writeFile(dir, "docs/decisions/adr/0001-choice.md", `---
status: review
enforced_by: [EV-02]
---
# ADR-0001 — Choice
## Context / Motivation
x
## Decision
x
## Alternatives Considered
x
## Consequences
x
## Review conditions
x
## References
x
`);
    const adrFail = runDocod(dir, ["verify", "docs/decisions/adr/0001-choice.md"]);
    assert.notEqual(adrFail.status, 0);
    assert.match(adrFail.out, /RETIRED case/);

    // System design traceability mismatch fails naming exact difference
    writeFile(dir, "docs/design/system-design.md", `---
status: review
---
# System Design
## Overview
x
## Architecture
x
## Components
> **COMP-01 — Auth**
> **Traces to:** RF-001, RF-002
## Data Flows
x
## Interfaces/APIs
x
## Data & Storage
x
## Traceability
| RF | Components |
|---|---|
| RF-001 | COMP-01 |
`);
    const sdFail = runDocod(dir, ["verify", "docs/design/system-design.md"]);
    assert.notEqual(sdFail.status, 0);
    assert.match(sdFail.out, /traceability invariant BROKEN.*RF-002/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("characterization: report --diagnostic renders dated snapshot HTML safely", () => {
  const dir = mkProj();
  try {
    writeFile(dir, "docs/quality/diagnostic/2026-12-04-audit.md", `---
status: review
report:
  date: "2026-12-04"
  target: "sample"
  thesis: "Test </script><script>alert(1)</script>"
  counts: { divs: 1, risks: 0, open_questions: 0, evidence_anchors: 1 }
  census: { evidence: 1, external: 0, git: 0, user_supplied: 0, decided: 0 }
  divs:
    - id: DIV-01
      title: "Mismatch"
      severity: critical
      stakes: "High"
---
# Diagnostic
`);
    const r = runDocod(dir, ["report", "--diagnostic"]);
    assert.equal(r.status, 0, r.out);
    const html = fs.readFileSync(path.join(dir, "docs/quality/diagnostic/2026-12-04-audit-report.html"), "utf-8");
    assert.doesNotMatch(html, /<\/script><script>alert\(1\)/, "script tag in JSON must be escaped");
    assert.match(html, /\\u003c\/script>/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
