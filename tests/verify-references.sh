#!/usr/bin/env bash
set -euo pipefail

# How one document points at another, and what the approve door stamps
# (1.28.0). Every case is a way the field paid for the tool's own mechanics:
# line numbers into governed documents that the runtime itself moved, a
# decision superseded under a document nothing warned, a stamp on text written
# after it was read.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d /tmp/docod-refs-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "✗ $*" >&2; exit 1; }
has() { printf '%s' "$2" | grep -q -- "$3" || fail "$1 — expected: $3"; }
hasnt() { if printf '%s' "$2" | grep -q -- "$3"; then fail "$1 — unexpected: $3"; fi; }
D() { node .docod/docod.mjs "$@" 2>&1 || true; }

bash "$ROOT/install.sh" "$TMP" >/dev/null
cd "$TMP"
mkdir -p docs/product docs/design docs/decisions/adr src

cat > src/keys.py <<'EOF'
def role_of(key):
    return "MEMBER"
EOF

cat > docs/product/frd.md <<'EOF'
---
status: review
---
# FRD

## Purpose
x
## Scope
x
## Functional Requirements

> **RF-001 — Key scope**
> **Acceptance criteria:**
> - **normal:** the declared scope applies
> **Provenance:** evidence `src/keys.py:2` `return "MEMBER"`

> **RF-002 — Export**
> **Acceptance criteria:**
> - **normal:** a CSV comes out
> **Provenance:** inferred

## Non-Functional
x
## Gaps
x
## Glossary
x
EOF

# ── where: an id resolves to its place, now ─────────────────────────────────
out="$(D where RF-002)"
has   "where finds the definition" "$out" "docs/product/frd.md:17  § Functional Requirements  \[frd · review\]"
out="$(D where RF-999)"
has   "where says undefined"       "$out" "RF-999 is DEFINED in no registered artifact"

# ── a line number into a governed document, before and after an approval ────
cat > docs/design/api-contract.md <<'EOF'
---
status: review
---
# API contract

## Overview
The scope rule is docs/product/frd.md:12 `RF-001 — Key scope`.
The export rule is docs/product/frd.md:17.
The default role is src/keys.py:2 `return "MEMBER"`.
EOF
out="$(D verify docs/design/api-contract.md)"
has   "doc anchors counted apart"  "$out" "2 reference(s) cite a GOVERNED DOCUMENT by line number (e.g. docs/product/frd.md:12)"
has   "the way out is named"       "$out" "docod.mjs where <ID>"
has   "code anchor still proven"   "$out" "1 file:line anchor(s) verified"
hasnt "doc anchor is not NAKED"    "$out" "NAKED file:line"
hasnt "not yet displaced"          "$out" "already point at the wrong line"

# the approval record grows the frontmatter: every body line moves
D approve docs/product/frd.md --by owner >/dev/null
out="$(D verify docs/design/api-contract.md)"
has   "displaced by the approval"  "$out" "1 already point at the wrong line"
out="$(D where RF-001)"
hasnt "the id did not move"        "$out" "frd.md:12 "
has   "where follows the document" "$out" "§ Functional Requirements  \[frd · approved\]"
# the approval envelope inventories the ids in the frontmatter: bookkeeping, not a citation
hasnt "frontmatter is not a citation" "$out" "docs/product/frd.md  ("
out="$(D where rf-001)"
has   "a lower-case id is the same id" "$out" "RF-001 is defined in:"

# ── approve what was read ────────────────────────────────────────────────────
out="$(D verify docs/design/api-contract.md)"
has   "verify prints the hash"     "$out" "content hash sha256:"
H="$(printf '%s' "$out" | grep -o 'content hash sha256:[0-9a-f]*' | head -1 | cut -d' ' -f3)"
printf '\nA sentence written after the reading.\n' >> docs/design/api-contract.md
out="$(D approve docs/design/api-contract.md --by owner --expect "$H")"
has   "stale read refused"         "$out" "NOT the content that was read"
grep -q '^status: review$' docs/design/api-contract.md || fail "a refused approve must not stamp"
H2="$(D verify docs/design/api-contract.md | grep -o 'content hash sha256:[0-9a-f]*' | head -1 | cut -d' ' -f3)"
out="$(D approve docs/design/api-contract.md --by owner --expect "$H2")"
has   "the read version is stamped" "$out" "approved by owner"

# the RE-approval: an approved document, edited, has a hash to approve too —
# and the one in its approval record is the version being replaced
printf '\nAn amendment after the approval.\n' >> docs/design/api-contract.md
out="$(D verify docs/design/api-contract.md)"
has   "amended version has a hash" "$out" "the AMENDED version being read (the approval on record is of $H2)"
H3="$(printf '%s' "$out" | grep -o 'content hash sha256:[0-9a-f]*' | head -1 | cut -d' ' -f3)"
[ "$H3" != "$H2" ] || fail "the amended hash must differ from the approved one"
out="$(D approve docs/design/api-contract.md --by owner --no-impact "test" --expect "$H2")"
has   "the replaced hash is named" "$out" "hash of the approval being REPLACED"
out="$(D approve docs/design/api-contract.md --by owner --no-impact "test" --expect "$H3")"
has   "the amended version is stamped" "$out" "approved by owner"

# ── standing on a superseded decision ────────────────────────────────────────
cat > docs/decisions/adr/0017-endpoints.md <<'EOF'
---
status: superseded
superseded_by: ADR-0018
---
# ADR-0017 — Endpoints are minimal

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
EOF
cat > docs/decisions/adr/0018-endpoints.md <<'EOF'
---
status: review
supersedes: ADR-0017
---
# ADR-0018 — Endpoints are minimal, anonymous route included

## Context / Motivation
Replaces ADR-0017.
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
cat > docs/design/system-design.md <<'EOF'
---
status: review
inputs:
  - artifact: adr
    key: 0017-endpoints
    hash: sha256:0000000000000000
---
# System design

## Overview & Goals
Per ADR-0017 the endpoints are minimal.
## High-Level Architecture
x
## Components
**COMP-01 — Api** serves RF-001.
## Data Flows
x
## Interfaces/APIs
x
## Data & Storage
x
EOF
out="$(D verify docs/design/system-design.md)"
has   "superseded dependency named" "$out" "depends on ADR-0017, which is SUPERSEDED by ADR-0018"
out="$(D verify docs/decisions/adr/0018-endpoints.md)"
hasnt "a record does not rot"       "$out" "which is SUPERSEDED"
out="$(D where ADR-0018)"
has   "where resolves an ADR"       "$out" "docs/decisions/adr/0018-endpoints.md"

echo "✓ reference and approval tests passed"
