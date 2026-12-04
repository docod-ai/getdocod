#!/usr/bin/env bash
set -euo pipefail

# Single permanent test & validation runner for the DOCOD repository.
# Runs preflight checks (so missing node/python never masquerades as a regex
# mismatch), dev validators, strict YAML duplicate-key check on migration.yaml,
# Node unit/characterization tests, and all shell integration suites.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail() { echo "✗ $*" >&2; exit 1; }

# ── Preflight ────────────────────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || fail "node (>= 18.3) not found in PATH"
command -v python3 >/dev/null 2>&1 || fail "python3 not found in PATH"

node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 18 || (maj === 18 && min < 3)) {
  console.error(`✗ node >= 18.3 required, found ${process.version}`);
  process.exit(1);
}
'

PY_YAML=""
for cand in python3 /usr/bin/python3; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import yaml' 2>/dev/null; then
    PY_YAML="$cand"; break
  fi
done
[ -n "$PY_YAML" ] || fail "pyyaml not available for validate-layers.py (pip install pyyaml)"

python3 -c 'import tomllib' 2>/dev/null || fail "python3 >= 3.11 (with tomllib) required for tests/install-adapters.sh"

echo "── Preflight ok (node $(node -v) · python3 $(python3 -V) · pyyaml via $PY_YAML)"

# ── 1. Dev validators & strict ledger parse ──────────────────────────────────
echo "── validate-layers.py"
"$PY_YAML" validate-layers.py

echo "── validate-readme.py"
python3 validate-readme.py

echo "── strict parse migration.yaml (duplicate keys refused)"
node --input-type=module -e '
import fs from "node:fs";
import { load, CORE_SCHEMA } from "./vendor/js-yaml.mjs";
load(fs.readFileSync("migration.yaml", "utf-8"), { schema: CORE_SCHEMA });
console.log("  ✓ migration.yaml parses cleanly under strict YAML 1.2 CORE_SCHEMA");
'

# ── 2. Node unit & characterization tests ────────────────────────────────────
echo "── node --test tests/*.test.mjs"
node --test tests/*.test.mjs

# ── 3. Shell integration suites ──────────────────────────────────────────────
for t in tests/verify-grammar.sh tests/verify-readings.sh tests/verify-references.sh tests/install-adapters.sh; do
  echo "── $t"
  bash "$t"
done

echo ""
echo "✅ ALL CHECKS AND TESTS PASSED"
