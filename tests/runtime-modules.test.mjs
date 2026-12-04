import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as docod from "../docod.mjs";
import * as rFs from "../runtime/fs.mjs";
import * as rFm from "../runtime/frontmatter.mjs";
import * as rModel from "../runtime/model.mjs";
import * as rApproval from "../runtime/approval.mjs";
import * as rGrammar from "../runtime/grammar.mjs";
import * as rReadings from "../runtime/readings.mjs";
import * as rStatus from "../runtime/status.mjs";
import * as rWhere from "../runtime/where.mjs";
import * as rApprove from "../runtime/approve.mjs";
import * as rWs from "../runtime/ws.mjs";
import * as rConfirm from "../runtime/confirm.mjs";
import * as rQuestion from "../runtime/question.mjs";
import * as rObserve from "../runtime/observe.mjs";
import * as rRebless from "../runtime/rebless.mjs";
import * as rReport from "../runtime/report.mjs";
import * as rVerify from "../runtime/verify/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const LEAF_MODULES = [
  ["runtime/fs.mjs", rFs],
  ["runtime/frontmatter.mjs", rFm],
  ["runtime/model.mjs", rModel],
  ["runtime/approval.mjs", rApproval],
  ["runtime/grammar.mjs", rGrammar],
  ["runtime/readings.mjs", rReadings],
];

const COMMAND_MODULES = [
  ["runtime/status.mjs", rStatus],
  ["runtime/where.mjs", rWhere],
  ["runtime/approve.mjs", rApprove],
  ["runtime/ws.mjs", rWs],
  ["runtime/confirm.mjs", rConfirm],
  ["runtime/question.mjs", rQuestion],
  ["runtime/observe.mjs", rObserve],
  ["runtime/rebless.mjs", rRebless],
  ["runtime/report.mjs", rReport],
  ["runtime/verify/index.mjs", rVerify],
];

const VERIFY_SUBMODULES = [
  "verify/core.mjs",
  "verify/yaml-contracts.mjs",
  "verify/specs.mjs",
  "verify/completeness.mjs",
  "verify/references.mjs",
  "verify/readings.mjs",
  "verify/cross-artifact.mjs",
  "verify/index.mjs",
];

test("module parity: docod.mjs re-exports every runtime/* symbol identically", () => {
  for (const [name, mod] of [...LEAF_MODULES, ...COMMAND_MODULES]) {
    for (const [key, val] of Object.entries(mod)) {
      assert.strictEqual(docod[key], val, `docod.mjs must re-export ${name}:${key} identically`);
    }
  }
});

test("runtime dependency graph: acyclic, no upward imports to docod.mjs, clean layering", () => {
  const leafSet = new Set(LEAF_MODULES.map(([n]) => n.slice("runtime/".length)));
  const topCmdSet = new Set(
    COMMAND_MODULES.map(([n]) => n.slice("runtime/".length)).filter((n) => !n.includes("/"))
  );
  const verifySet = new Set(VERIFY_SUBMODULES);
  const runtimeDir = path.join(ROOT, "runtime");
  const walkMjs = (dir, prefix = "") => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) out.push(...walkMjs(path.join(dir, ent.name), rel));
      else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(rel);
    }
    return out;
  };
  const files = walkMjs(runtimeDir).sort();
  assert.deepEqual(files, [...leafSet, ...topCmdSet, ...verifySet].sort(), "every runtime/**/*.mjs must be accounted for in module tests");

  const graph = new Map();
  for (const f of files) {
    const src = fs.readFileSync(path.join(runtimeDir, f), "utf-8");
    const deps = [];
    for (const m of src.matchAll(/from\s+["']([^"']+)["']/g)) {
      const spec = m[1];
      assert.ok(!spec.includes("docod.mjs"), `${f} must not import docod.mjs (${spec})`);
      if (spec.startsWith(".")) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
        if (topCmdSet.has(f)) {
          assert.ok(leafSet.has(resolved), `command module ${f} must only import leaf modules, not ${resolved}`);
        } else if (verifySet.has(f) && f !== "verify/index.mjs") {
          const allowed = leafSet.has(resolved) || (f === "verify/yaml-contracts.mjs" && resolved === "observe.mjs");
          assert.ok(allowed, `verify checker ${f} has disallowed import ${resolved}`);
        }
        deps.push(resolved);
      }
    }
    graph.set(f, deps);
  }
  const state = new Map(); // 1=visiting, 2=visited
  const visit = (node, trail) => {
    state.set(node, 1);
    for (const next of graph.get(node) || []) {
      assert.notEqual(state.get(next), 1, `circular import detected: ${[...trail, next].join(" -> ")}`);
      if (!state.has(next)) visit(next, [...trail, next]);
    }
    state.set(node, 2);
  };
  for (const f of files) if (!state.has(f)) visit(f, [f]);
});

test("runtime/fs.mjs: globq, isFileSafe, isDirSafe, atomicWriteFileSync, withQueueLock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-mod-fs-"));
  try {
    fs.mkdirSync(path.join(dir, "a/b/c"), { recursive: true });
    fs.writeFileSync(path.join(dir, "a/one.md"), "1");
    fs.writeFileSync(path.join(dir, "a/b/c/two.md"), "2");
    fs.symlinkSync("/nonexistent/dangling", path.join(dir, "broken"));

    assert.equal(rFs.isFileSafe(path.join(dir, "a/one.md")), true);
    assert.equal(rFs.isFileSafe(path.join(dir, "broken")), false);
    assert.equal(rFs.isDirSafe(path.join(dir, "a/b")), true);
    assert.equal(rFs.isDirSafe(path.join(dir, "broken")), false);

    const deep = rFs.globq(path.join(dir, "a", "**", "*.md"));
    assert.deepEqual(deep.map((p) => path.relative(dir, p)), ["a/b/c/two.md", "a/one.md"]);

    // Atomic write preserves mode and symlink
    const target = path.join(dir, "secret.md");
    fs.writeFileSync(target, "old", { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    const link = path.join(dir, "link.md");
    fs.symlinkSync(target, link);
    rFs.atomicWriteFileSync(link, "new");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, "utf-8"), "new");
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);

    // Lock creates and releases cleanly
    const q = path.join(dir, "q.yaml");
    const res = rFs.withQueueLock(q, () => {
      assert.equal(fs.existsSync(q + ".lock"), true);
      return 42;
    });
    assert.equal(res, 42);
    assert.equal(fs.existsSync(q + ".lock"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("runtime/frontmatter.mjs: CORE_SCHEMA keeps ISO dates as strings and body hash ignores frontmatter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-mod-fm-"));
  try {
    const parsed = rFm.yload("at: 2026-12-04\ncount: 3\n");
    assert.equal(typeof parsed.at, "string");
    assert.equal(parsed.at, "2026-12-04");
    assert.equal(parsed.count, 3);

    const f = path.join(dir, "doc.md");
    fs.writeFileSync(f, "---\nstatus: review\n# ----\n---\n# Title\nBody\n");
    const h1 = rFm.sha256Body(f);
    assert.equal(h1, rFm.sha256Text("---\nstatus: approved\nby: owner\n---\n# Title\nBody\n"));

    const [fm, body] = rFm.readFrontmatter(f);
    assert.equal(fm.status, "review");
    assert.equal(body, "\n# Title\nBody\n");

    fm.status = "approved";
    rFm.writeFrontmatter(f, fm);
    assert.equal(rFm.sha256Body(f), h1, "writing frontmatter must not alter body hash");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("runtime/model.mjs: docsRoot, resolvePaths, seq parsers, effectiveStatusFrom, possibleActions", () => {
  assert.equal(rModel.docsRoot({}), "docs/");
  assert.equal(rModel.docsRoot({ docsRoot: "spec-docs" }), "spec-docs/");

  const paths = rModel.resolvePaths("{target.tasksRoot}prd-{ws}/{seq}_task.md", "/repo", {
    docsRoot: "docs/",
    targets: {
      api: { path: "services/api", tasksRoot: "services/api/tasks/" },
      web: { path: "apps/web", tasksRoot: "apps/web/tasks/" },
    },
  }, "auth");
  assert.deepEqual(paths, [
    "/repo/services/api/tasks/prd-auth/*_task.md",
    "/repo/apps/web/tasks/prd-auth/*_task.md",
  ]);

  assert.equal(rModel.recordSeq("evidencias", "evidencias-2.0.md"), 2);
  assert.equal(rModel.recordSeq("codereview", "codereview.md"), null);
  assert.equal(rModel.taskSeq("0012_task.md"), 12);

  const hash = rFm.sha16("body");
  assert.deepEqual(rModel.effectiveStatusFrom({ status: "approved", approval: { content_hash: hash } }, hash), ["approved", null, null]);
  assert.equal(rModel.effectiveStatusFrom({ status: "approved", approval: { content_hash: "sha256:0000000000000000", by: "a", at: "2026-01-01" } }, hash)[0], "review");
  assert.equal(rModel.effectiveStatusFrom({ status: "approved" }, hash)[0], "approved?");

  const [pos, blk] = rModel.possibleActions(
    {
      frd: [["docs/product/frd.md", "approved", null, null]],
      "design-review": [["docs/quality/design-review/sd.md", "review", null, "approved_with_comments"]],
    },
    {
      "task-extraction": {
        contract: {
          actions: {
            extract: {
              requires: [
                { artifact: "frd", status: ["approved"], waivable: false },
                { artifact: "design-review", status: ["approved"], waivable: true },
              ],
            },
            blocked_act: {
              requires: [{ artifact: "prd", status: ["approved"], waivable: false }],
            },
          },
        },
      },
    }
  );
  assert.deepEqual(pos, ["task-extraction.extract"]);
  assert.equal(blk.length, 1);
  assert.equal(blk[0][0], "task-extraction.blocked_act");
});

test("runtime/approval.mjs: computeEnvelope, envelopeDiff, previousOf, buildApprovalRecord", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-mod-appr-"));
  try {
    const art = { sections: ["Overview", "Goals"], protected: [2] };
    const f = path.join(dir, "prd.md");
    fs.writeFileSync(f, "---\nstatus: review\n---\n# PRD\n\n## Overview\nRF-001\n\n## Goals\np95 < 100ms\n");
    const rec = rApproval.buildApprovalRecord(f, art, { by: "alice", prevApproval: null });
    assert.equal(rec.by, "alice");
    assert.ok(rec.content_hash.startsWith("sha256:"));
    assert.equal(rec.envelope.sections, 2);
    assert.deepEqual(rec.envelope.ids, ["RF-001"]);
    assert.ok(rec.envelope.protected["2"]);

    // Edit protected section -> broken leg named
    fs.writeFileSync(f, "---\nstatus: review\n---\n# PRD\n\n## Overview\nRF-001\n\n## Goals\np95 < 300ms\n");
    const diff = rApproval.envelopeDiff(rec.envelope, rApproval.computeEnvelope(f, art), art);
    assert.equal(diff.length, 1);
    assert.match(diff[0], /protected section 2 \('Goals'\)/);

    const rec2 = rApproval.buildApprovalRecord(f, art, { by: "bob", prevApproval: rec, extra: { rebless_reason: "sync" } });
    assert.equal(rec2.previous.by, "alice");
    assert.equal(rec2.previous.content_hash, rec.content_hash);
    assert.equal(rec2.rebless_reason, "sync");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("runtime/grammar.mjs: defAt, idBlocks, provenanceCensus, dimensionCensus", () => {
  assert.deepEqual(rGrammar.defAt("### 4.2 RF-003 — Title", rGrammar.RF_PAT), { id: "RF-003", kind: "heading", level: 3, lead: true });
  assert.equal(rGrammar.defAt("> **Dependencies:** RF-004", rGrammar.RF_PAT), null);
  assert.equal(rGrammar.defAt("| RF-001 | summary |", rGrammar.RF_PAT), null);
  assert.deepEqual(rGrammar.defAt("| DIV-API-01 | x |", rGrammar.DIV_PAT, { cell: true }), { id: "DIV-API-01", kind: "cell", level: 6, lead: true });

  const body = [
    "## Functional Requirements",
    "> **RF-001 — First**",
    "> **Acceptance criteria:**",
    "> - **normal:** works",
    "> - **boundary:** zero items",
    "> - **error:** 400",
    "> - **state:** idempotent",
    "> **Provenance:** user-supplied",
    "> **RF-002 — Second**",
    "> **Acceptance criteria:**",
    "> - **normal:** ok",
    "> **Provenance:** inferred",
  ].join("\n");
  const pc = rGrammar.provenanceCensus(body);
  assert.equal(pc.defs, 2);
  assert.equal(pc.user, 1);
  assert.equal(pc.inferred, 1);
  const dc = rGrammar.dimensionCensus(body);
  assert.equal(dc.rfs, 2);
  assert.deepEqual(dc.missing, ["RF-002 (boundary, error, state)"]);
});

test("runtime/readings.mjs: markPrefixes, readingMarks, confirmationsFile, readingsState", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-mod-read-"));
  try {
    const arts = {
      "system-design": { reading_marks: ["SD-A"] },
      "api-contract": { reading_marks: ["AC-A"] },
    };
    const inst = { docsRoot: "docs/" };
    const docPath = path.join(dir, "docs/design/system-design.md");
    const body = [
      "The worker polls every 5s. (SD-A01)",
      "External callers cannot bypass auth. (SD-A02 · restricts)",
      "Per contract (AC-A01), responses wrap errors.",
      "Unregistered note. (ZZ-A01)",
    ].join("\n");

    const st = rReadings.readingsState(dir, inst, docPath, body, "system-design", arts);
    assert.deepEqual([...st.marks.keys()], ["SD-A01", "SD-A02"]);
    assert.deepEqual(st.unknown, [["ZZ-A", 1]]);
    assert.deepEqual(st.attention, ["SD-A02", "SD-A01"]);
    assert.equal(st.tag("SD-A02"), "SD-A02 [restricts]");
    assert.equal(
      rReadings.confirmationsFile(dir, inst, path.join(dir, "docs/workstreams/auth/design/system-design.md")),
      path.join(dir, "docs/workstreams/auth/decisions/confirmations.yaml")
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("runtime/observe.mjs & runtime/question.mjs: helpers work directly from extracted command modules", () => {
  assert.deepEqual(rObserve.SEVERITIES, ["critical", "high", "medium", "low"]);
  assert.deepEqual(rObserve.parseBandWhen("over 2.5sigma"), { dir: "over", n: 2.5, sigma: true });
  assert.equal(rObserve.parseBandWhen("bad syntax"), null);
  assert.equal(rQuestion.eqFile("/repo", { docsRoot: "spec-docs" }), "/repo/spec-docs/decisions/external-questions.yaml");
  assert.deepEqual(rQuestion.parseQueueOrDie("q.yaml", "- id: EQ-01\n  state: open\n", "append"), [{ id: "EQ-01", state: "open" }]);
});

test("runtime/verify/index.mjs: VERIFY_PIPELINE has 19 ordered stages and runVerifyChecks returns structured results", () => {
  assert.equal(rVerify.VERIFY_PIPELINE.length, 19);
  assert.deepEqual(
    rVerify.VERIFY_PIPELINE.map((fn) => fn.name),
    [
      "checkCore",
      "checkExternalQuestions",
      "checkBands",
      "checkEvals",
      "checkTraceability",
      "checkFrd",
      "checkEnforcementEdge",
      "checkRefutationFloor",
      "checkBenignPath",
      "checkCompleteness",
      "checkAdrLinks",
      "checkSupersededKeyAndProseHashes",
      "checkAnchors",
      "checkReadings",
      "checkDecisionSources",
      "checkAbsoluteAbsence",
      "checkTaskCoverage",
      "checkInputs",
      "checkAttributionMismatch",
    ]
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docod-mod-verify-"));
  try {
    execFileSync("bash", [path.join(ROOT, "install.sh"), dir, "--adapter", "agents-1"], { stdio: "pipe" });
    const doc = path.join(dir, "docs/product/prd.md");
    fs.mkdirSync(path.dirname(doc), { recursive: true });
    fs.writeFileSync(doc, [
      "---",
      "status: review",
      "---",
      "# PRD",
      "## Problem",
      "x",
      "## Users",
      "x",
      "## Goals",
      "x",
      "## Non-goals",
      "x",
      "## Success metrics",
      "x",
      "## Constraints",
      "x",
      "## Risks",
      "x",
      "## Open questions",
      "x",
      "## Out of scope",
      "x",
    ].join("\n") + "\n");
    const res = rVerify.runVerifyChecks(dir, doc);
    assert.equal(res.selfKey, "prd");
    assert.equal(res.fails.length, 0);
    assert.ok(res.oks.some((s) => s.includes("frontmatter parses")));
    assert.ok(res.oks.some((s) => s.includes("registered artifact: prd")));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("installer ships runtime/**/*.mjs in both rsync and tar fallback modes and runs status, report, verify", () => {
  const expectedFiles = [
    ...LEAF_MODULES.map(([n]) => n.slice("runtime/".length)),
    ...COMMAND_MODULES.map(([n]) => n.slice("runtime/".length)).filter((n) => !n.includes("/")),
    ...VERIFY_SUBMODULES,
  ];
  for (const forceTar of ["0", "1"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `docod-mod-inst-${forceTar}-`));
    try {
      execFileSync("bash", [path.join(ROOT, "install.sh"), dir, "--adapter", "agents-1"], {
        env: { ...process.env, DOCOD_INSTALL_FORCE_TAR: forceTar },
        stdio: "pipe",
      });
      for (const modFile of expectedFiles) {
        assert.ok(fs.existsSync(path.join(dir, ".docod", "runtime", modFile)), `missing .docod/runtime/${modFile} (forceTar=${forceTar})`);
      }
      const r = spawnSync(process.execPath, [".docod/docod.mjs", "status"], { cwd: dir, encoding: "utf-8" });
      assert.equal(r.status, 0, r.stderr);
      const rep = spawnSync(process.execPath, [".docod/docod.mjs", "report"], { cwd: dir, encoding: "utf-8" });
      assert.equal(rep.status, 0, rep.stderr);
      assert.ok(fs.existsSync(path.join(dir, ".docod", "report.html")), "report must write .docod/report.html at bundle root");
      assert.ok(!fs.existsSync(path.join(dir, ".docod", "runtime", "report.html")), "report must not write inside .docod/runtime/");
      const prd = path.join(dir, "docs/product/prd.md");
      fs.mkdirSync(path.dirname(prd), { recursive: true });
      fs.writeFileSync(prd, "---\nstatus: review\n---\n# PRD\n## 1\n## 2\n## 3\n## 4\n## 5\n## 6\n## 7\n## 8\n## 9\n");
      const ver = spawnSync(process.execPath, [".docod/docod.mjs", "verify", "docs/product/prd.md"], { cwd: dir, encoding: "utf-8" });
      assert.equal(ver.status, 0, ver.stdout + ver.stderr);
      assert.match(ver.stdout, /VERIFY OK/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
