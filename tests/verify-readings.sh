#!/usr/bin/env bash
set -euo pipefail

# The agent's readings (1.29.0): marks, kinds, the human's confirmation and
# the state derived from it. The shapes are the ones two real documents carry
# — a mark closing a sentence, two marks on one sentence, a mark alone under a
# table, a mark that opens a list, another document's mark cited as a source,
# line citations written `system design L834`.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d /tmp/docod-readings-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "✗ $*" >&2; exit 1; }
has() { printf '%s' "$2" | grep -q -- "$3" || fail "$1 — expected: $3"; }
hasnt() { if printf '%s' "$2" | grep -q -- "$3"; then fail "$1 — unexpected: $3"; fi; }
D() { node .docod/docod.mjs "$@" 2>&1 || true; }

bash "$ROOT/install.sh" "$TMP" >/dev/null
cd "$TMP"
mkdir -p docs/design docs/decisions/log

cat > docs/decisions/log/system-design.yaml <<'EOF'
- key: system-design-q02-components
  question: "Are these the components?"
  answer: "Yes."
  provenance: user-supplied
  asked_by: system-design
  asked_at: 2026-01-01
  affects: [system-design]
EOF

cat > docs/design/system-design.md <<'EOF'
---
status: review
---
# System design

## Overview & Goals
The user confirmed the cuts (`system-design-q02-components`). The cache is
optional (`system-design-q09-never-recorded`).

## High-Level Architecture
COMP-08 runs in the build and in CI, not at install. (SD-A01)
The outbox is written in the same transaction (ADR-0014 §2), by its own context (SD-A02). COMP-03 no longer depends on COMP-02. (SD-A03 · reading)

## Components
> **COMP-01 — Lifecycle**
> **Does not do:** resolve packages (COMP-09); check permission, because the caller already did. (SD-A04)
> **Talks to:** COMP-05, which applies the migrations (SD-A05, replaces SD-A04 on this line). (SD-A06 · rule)
> **Owns:** the registry of installed modules. Module authors may not declare controllers. (SD-A07 · restricts)

| Package | Owner |
|---|---|
| `sdk` | Framework |

(SD-A08)

Criteria (SD-A09 · interprets):
- one per module
- none shared

As the contract says (AC-12), the route is the host's; see system design L834 and ADR-0012 L140.

## Data Flows
x
## Interfaces/APIs
x
## Data & Storage
x
EOF

# ── the state, before any confirmation ───────────────────────────────────────
out="$(D verify docs/design/system-design.md)"
has   "marks counted, kinds named"    "$out" "agent readings: 9 mark(s) — 0 confirmed · 0 rewritten since confirmation · 9 never confirmed (5 unclassified · 1 reading · 1 rule · 1 restricts · 1 interprets)"
has   "risky kinds first, tagged"     "$out" "NEVER confirmed by the human — SD-A06 \[rule\], SD-A07 \[restricts\], SD-A09 \[interprets\], SD-A01"
hasnt "another document's mark"       "$out" "AC-12"
has   "Lnnn citations counted"        "$out" "2 reference(s) cite a GOVERNED DOCUMENT by line number (e.g. system design L834) — 2 in the \`Lnnn\` form"
has   "a cited key resolves"          "$out" "1 decisions-log key(s) cited in this document resolve"
has   "a cited key in no log"         "$out" "1 cited key(s) are in NO decisions log — \`system-design-q09-never-recorded\`"

# ── where a mark lives ───────────────────────────────────────────────────────
out="$(D where SD-A07)"
has   "where reads a mark"            "$out" "SD-A07 is an agent's reading \[restricts\], never confirmed, in docs/design/system-design.md"
has   "the sentence it closes"        "$out" "Module authors may not declare controllers."
out="$(D where SD-A08)"
has   "a mark under a table"          "$out" "| \`sdk\` | Framework |"
out="$(D where SD-A09)"
has   "a mark that opens a list"      "$out" "none shared"
out="$(D where SD-A06)"
has   "two marks, one sentence"       "$out" "COMP-05, which applies the migrations"

# ── the human confirms: a range takes the plain readings and holds the rest ─
out="$(D confirm docs/design/system-design.md --marks SD-A01..SD-A09 --by owner)"
has   "the range confirms six"        "$out" "6 reading(s) confirmed by owner"
has   "the risky ones are held"       "$out" "HELD, not confirmed"
has   "held ones are named"           "$out" "SD-A06 \[rule\], SD-A07 \[restricts\], SD-A09 \[interprets\]"
out="$(D verify docs/design/system-design.md)"
has   "state after the range"         "$out" "6 confirmed · 0 rewritten since confirmation · 3 never confirmed"
has   "one by one is said"            "$out" "read ONE BY ONE and named in the command"

out="$(D confirm docs/design/system-design.md --marks SD-A07 --by owner)"
has   "a named risky one prints"      "$out" "SD-A07 \[restricts\] — you are confirming:"
has   "its sentence is shown"         "$out" "Module authors may not declare controllers."
has   "and is recorded"               "$out" "1 reading(s) confirmed by owner"
out="$(D confirm docs/design/system-design.md --marks SD-A99 --by owner)"
has   "an unknown mark is refused"    "$out" "not a mark of this document: SD-A99"
out="$(D confirm docs/design/system-design.md --marks SD-A01 --by owner)"
has   "nothing to confirm twice"      "$out" "nothing to confirm: 1 already confirmed and unchanged"

# ── a confirmed sentence is rewritten: pending again, by itself ─────────────
sed -i.bak 's/COMP-08 runs in the build and in CI, not at install/COMP-08 runs in the build, in CI and at install/' docs/design/system-design.md && rm -f docs/design/system-design.md.bak
out="$(D verify docs/design/system-design.md)"
has   "the rewrite is seen"           "$out" "1 sentence(s) were REWRITTEN after the human confirmed them — SD-A01"
has   "the count moved"               "$out" "6 confirmed · 1 rewritten since confirmation · 2 never confirmed"
# an edit to a SOURCED sentence next to it does not touch any confirmation
sed -i.bak 's/The cache is$/The cache stays/' docs/design/system-design.md && rm -f docs/design/system-design.md.bak
out="$(D verify docs/design/system-design.md)"
has   "a sourced sentence is free"    "$out" "6 confirmed · 1 rewritten since confirmation · 2 never confirmed"

# ── whose mark it is: declared by the registry, never decided by majority ───
# a contract with ONE reading of its own that cites FOUR of the system design's
cat > docs/design/api-contract.md <<'EOF'
---
status: review
---
# API contract

## Overview
The route is anonymous. (AC-01)
Per the design (SD-A10), (SD-A11), (SD-A12) and (SD-A13), the queue is shared.
The envelope is versioned (AC-A02, the reading of ADR-3 was kept).
EOF
out="$(D verify docs/design/api-contract.md)"
# the runtime knows no project: a bare (AC-01) is anybody's acceptance
# criterion until THIS project says it is a reading's mark
has   "the method's grammar only"     "$out" "agent readings: 1 mark(s) — 0 confirmed · 0 rewritten since confirmation · 1 never confirmed (1 unclassified)"
has   "the canonical mark is listed"  "$out" "NEVER confirmed by the human — AC-A02"
hasnt "a bare AC is not a reading"    "$out" "AC-01"
hasnt "a citation is not a reading"   "$out" "SD-A1"
out="$(D confirm docs/design/api-contract.md --marks SD-A10 --by owner)"
has   "a citation is not confirmable" "$out" "not a mark of this document: SD-A10"
# the project declares its own prefix, in its own file
printf '\nreading_marks:\n  api-contract: [AC-]\n' >> docod.yaml
out="$(D verify docs/design/api-contract.md)"
has   "the project's prefix is read"  "$out" "agent readings: 2 mark(s) — 0 confirmed · 0 rewritten since confirmation · 2 never confirmed (2 unclassified)"
has   "its own mark is listed"        "$out" "NEVER confirmed by the human — AC-01, AC-A02"
# …and cannot take a prefix that names another artifact
cp docod.yaml docod.yaml.keep
printf '  data-design: [SD-A]\n' >> docod.yaml
out="$(D verify docs/design/api-contract.md)"
has   "a prefix names one artifact"   "$out" "prefix 'SD-A' declared for 'data-design' already belongs to 'system-design'"
mv docod.yaml.keep docod.yaml
# the data design: its own prefix is declared too, the design's marks are citations
cat > docs/design/data-design.md <<'EOF'
---
status: review
---
# Data design

## 1. Overview & Access Pattern
One table per module. (DD-A01 · rule)
As the design says (SD-A10) and (SD-A11), the queue is shared.
EOF
out="$(D verify docs/design/data-design.md)"
has   "the data design's own mark"    "$out" "agent readings: 1 mark(s) — 0 confirmed · 0 rewritten since confirmation · 1 never confirmed (1 rule)"
# a prefix NOBODY declares is said, counted for no one, and confirmable by no one
printf 'Indexes follow the queries. (XX-A01)\nAnd the keys. (XX-A02)\n' >> docs/design/data-design.md
out="$(D verify docs/design/data-design.md)"
has   "an undeclared prefix is named" "$out" "2 mark(s) carry a prefix NO artifact declares (XX-A: 2)"
# the way out is the PROJECT's file — never the installed registry, which the
# next install overwrites and which knows no project
has   "the way out is docod.yaml"     "$out" "declare the prefix in THIS project's docod.yaml — \`reading_marks: { data-design: \[XX-A\] }\`"
hasnt "never the shared registry"     "$out" "in spec/artifacts.yaml"
has   "the declared one still counts" "$out" "agent readings: 1 mark(s)"
out="$(D confirm docs/design/data-design.md --marks XX-A01..XX-A02 --by owner)"
has   "confirm does not guess"        "$out" "not a mark of this document: XX-A01..XX-A02"

# ── documents that only CITE a reading have none of their own ───────────────
# (first run on a real project: three ADRs and an impact report that cite a
#  data-design or security-design mark were listed as having pending readings)
mkdir -p docs/decisions/adr docs/quality/design-review
cat > docs/decisions/adr/0019-primary-key-type.md <<'EOF'
---
status: review
---
# ADR-0019 — Primary key type

## Context / Motivation
The data design chose the key per table (DD-A29).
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
EOF
out="$(D verify docs/decisions/adr/0019-primary-key-type.md)"
hasnt "an ADR that cites has none"    "$out" "agent readings"
hasnt "and nothing to warn"           "$out" "readings:"

# ── a review is a record: its own readings are observed, never chased ───────
cat > docs/quality/design-review/data-design-2026-01-01.md <<'EOF'
---
status: review
verdict: approved
---
# Design review — data design

## Verdict
The model holds. (DR-A01)
The table per module (DD-A01) is consistent with the boundary. (DR-A02)
EOF
out="$(D verify docs/quality/design-review/data-design-2026-01-01.md)"
has   "a record's readings are seen"  "$out" "agent readings: 2 mark(s) — 0 confirmed · 0 rewritten since confirmation · 2 never confirmed (2 unclassified) — a record of a moment: observed, not chased"
hasnt "and not chased"                "$out" "NEVER confirmed by the human"
hasnt "the reviewed doc's mark"       "$out" "DD-A"

# ── the stamp is told what it covers ─────────────────────────────────────────
out="$(D approve docs/design/system-design.md --by owner)"
has   "the attention list"            "$out" "carries 3 agent reading(s) you have not confirmed as written (1 rewritten since you did, 2 never): SD-A06 \[rule\], SD-A09 \[interprets\], SD-A01"
has   "printed, not blocking"         "$out" "approved by owner"

# ── a confirmations log that does not parse is a loss, never "none" ─────────
printf '\n  - broken: [\n' >> docs/decisions/log/confirmations.yaml
out="$(D verify docs/design/system-design.md)"
has   "a broken log fails"            "$out" "confirmations.yaml does not parse"
out="$(D confirm docs/design/system-design.md --marks SD-A06 --by owner)"
has   "and is never appended to"      "$out" "nothing was written"

echo "✓ readings tests passed"
