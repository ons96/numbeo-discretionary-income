#!/usr/bin/env bash
# Prove the deployed site is up and carrying data.
#
# The publish workflow checks the payload before deploy. This checks what a
# reader actually gets afterwards: a 200 page with its title, and a payload
# that is not empty. Run it by hand, or from .github/workflows/smoke.yml.
#
# Overrides, for testing the failure path:
#   SMOKE_BASE=https://example.invalid SMOKE_ATTEMPTS=1 bash scripts/smoke.sh
set -euo pipefail

BASE="${SMOKE_BASE:-https://ons96.github.io/numbeo-discretionary-income}"
ATTEMPTS="${SMOKE_ATTEMPTS:-6}"
SLEEP_SECONDS="${SMOKE_SLEEP:-10}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

fetch() {  # fetch <url> <dest>
  local url="$1" dest="$2" attempt=1 code
  while :; do
    code="$(curl -sS -o "$dest" -w '%{http_code}' --max-time 20 "$url" || echo 000)"
    if [[ "$code" == "200" ]]; then
      return 0
    fi
    if (( attempt >= ATTEMPTS )); then
      fail "$url returned $code after $attempt attempt(s)"
    fi
    echo "  $url -> $code, retry $attempt/$ATTEMPTS in ${SLEEP_SECONDS}s"
    sleep "$SLEEP_SECONDS"
    attempt=$((attempt + 1))
  done
}

echo "smoke: $BASE"

fetch "$BASE/" "$TMP/index.html"
grep -qi "discretionary income" "$TMP/index.html" \
  || fail "index page no longer contains its title text"

fetch "$BASE/data.json" "$TMP/data.json"
python3 - "$TMP/data.json" <<'PY'
import json
import sys

with open(sys.argv[1]) as handle:
    data = json.load(handle)
count = data.get("count") or 0
fx = len(data.get("fx") or {})
print(f"  payload: {count} cities, {fx} currencies, fxDate={data.get('fxDate')}")
if count < 100:
    print(f"FAIL: only {count} cities in the live payload", file=sys.stderr)
    sys.exit(1)
if fx < 100:
    print(f"FAIL: only {fx} currencies in the live payload", file=sys.stderr)
    sys.exit(1)
PY

echo "ok: site is up and the payload has data"
