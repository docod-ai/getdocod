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
has   "the contract's own marks"      "$out" "agent readings: 2 mark(s) — 0 confirmed · 0 rewritten since confirmation · 2 never confirmed (2 unclassified)"
has   "its own mark is listed"        "$out" "NEVER confirmed by the human — AC-01, AC-A02"
hasnt "a citation is not a reading"   "$out" "SD-A1"
out="$(D confirm docs/design/api-contract.md --marks SD-A10 --by owner)"
has   "a citation is not confirmable" "$out" "not a mark of this document: SD-A10"
# an artifact that declares no prefix: another artifact's prefix is a citation…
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
has   "undeclared, one prefix left"   "$out" "agent readings: 1 mark(s) — 0 confirmed · 0 rewritten since confirmation · 1 never confirmed (1 rule)"
# …and with two prefixes nobody declares, the machine does not choose
printf 'Indexes follow the queries. (XX-A01)\nAnd the keys. (XX-A02)\n' >> docs/design/data-design.md
out="$(D verify docs/design/data-design.md)"
has   "ambiguity is said, not guessed" "$out" "carries marks of 2 prefixes (XX-A: 2, DD-A: 1)"
hasnt "and nothing is counted"        "$out" "agent readings:"
out="$(D confirm docs/design/data-design.md --marks XX-A01..XX-A02 --by owner)"
has   "confirm refuses to guess"      "$out" "will not guess"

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
