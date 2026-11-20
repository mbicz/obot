#!/usr/bin/env bash
# One entry point: baseline TLC checks, negative proof, and real-code witnesses.
set -u -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"
JAR="$HERE/.tools/tla2tools-1.8.0.jar"
URL="https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar"
SHA256="fdffef247f563ef6edbfd44958d2a82db79e7564e07cb673262d896353fa6713"

for tool in java curl shasum bun; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'TOOL ERROR: required command not found: %s\n' "$tool" >&2
    exit 2
  fi
done
mkdir -p "$HERE/.tools" "$HERE/.work"

if [[ ! -f "$JAR" ]] || [[ "$(shasum -a 256 "$JAR" | awk '{print $1}')" != "$SHA256" ]]; then
  printf 'TOOL: downloading pinned TLC v1.8.0 into verification/chat-idempotency/.tools\n'
  curl -fL --retry 3 --output "$JAR.tmp" "$URL" || exit 2
  actual="$(shasum -a 256 "$JAR.tmp" | awk '{print $1}')"
  if [[ "$actual" != "$SHA256" ]]; then
    printf 'TOOL ERROR: TLC checksum mismatch: got %s want %s\n' "$actual" "$SHA256" >&2
    rm -f "$JAR.tmp"
    exit 2
  fi
  mv "$JAR.tmp" "$JAR"
fi
printf 'TOOL: TLC v1.8.0; jar rev bc1b506; sha256=%s\n' "$SHA256"
printf 'SYNC: b03743df2f956e574a602f477aefefbfe59ba8cf\n'

overall=0

# Run TLC without deadlock checking because terminal rejected/completed requests
# intentionally quiesce. Fairness is in the module's Spec for liveness checks.
run_tlc() {
  local name="$1"
  local log="$HERE/.work/$name/tlc.log"
  rm -rf "$HERE/.work/$name"
  mkdir -p "$HERE/.work/$name"
  java -cp "$JAR" tlc2.TLC \
    -deadlock -workers 1 -noGenerateSpecTE \
    -metadir "$HERE/.work/$name/states" \
    -teSpecOutDir "$HERE/.work/$name" \
    -config "$HERE/$name.cfg" "$HERE/ChatIdempotency.tla" >"$log" 2>&1
  TLC_STATUS=$?
  TLC_LOG="$log"
}

expect_pass() {
  local name="$1"
  run_tlc "$name"
  if [[ "$TLC_STATUS" -eq 0 ]]; then
    printf 'PASS baseline %s (%s)\n' "$name" "$(grep -E 'states generated, [0-9]+ distinct states found' "$TLC_LOG" | tail -1)"
  else
    printf 'UNEXPECTED CHECK FAILURE %s (TLC exit %s): %s\n' "$name" "$TLC_STATUS" "$TLC_LOG" >&2
    cat "$TLC_LOG" >&2
    overall=1
  fi
}

finding_or_pass() {
  local name="$1"
  run_tlc "$name"
  if [[ "$TLC_STATUS" -eq 0 ]]; then
    printf 'PASS baseline %s: every attempt returns the recorded reply\n' "$name"
  elif grep -q 'Temporal property EventuallyAllSucceed was violated' "$TLC_LOG"; then
    printf 'PRODUCT FINDING %s: EventuallyAllSucceed counterexample (trace: %s)\n' "$name" "$TLC_LOG"
    overall=1
  else
    printf 'TOOL/MODEL ERROR %s (TLC exit %s): %s\n' "$name" "$TLC_STATUS" "$TLC_LOG" >&2
    cat "$TLC_LOG" >&2
    overall=1
  fi
}

expect_violation() {
  local name="$1"
  run_tlc "$name"
  if [[ "$TLC_STATUS" -ne 0 ]] && grep -q 'Invariant LedgerAtMostOnce is violated' "$TLC_LOG"; then
    printf 'PASS negative proof %s: removing entries.id uniqueness makes LedgerAtMostOnce fail (trace: %s)\n' "$name" "$TLC_LOG"
  else
    printf 'NEGATIVE PROOF FAILED %s: broken model was not rejected (TLC exit %s): %s\n' "$name" "$TLC_STATUS" "$TLC_LOG" >&2
    cat "$TLC_LOG" >&2
    overall=1
  fi
}

expect_pass safety
finding_or_pass retry
finding_or_pass concurrent
expect_violation broken-no-owner-unique

printf '\nREAL-CODE PROPERTY WITNESSES (real Ledger + separate app process + local provider)\n'
bun "$HERE/witness.ts"
witness_status=$?
case "$witness_status" in
  0)
    printf 'PASS all real-code desired properties\n'
    ;;
  1)
    printf 'REAL-CODE PRODUCT FINDING: at least one desired property failed; verification remains NOT VERIFIED\n'
    overall=1
    ;;
  *)
    printf 'WITNESS HARNESS ERROR: real-code check failed to run correctly (exit %s)\n' "$witness_status" >&2
    overall=1
    ;;
esac

if [[ "$overall" -ne 0 ]]; then
  printf '\nRESULT: NOT VERIFIED — a product property failed or verification errored; no property was weakened.\n'
else
  printf '\nRESULT: VERIFIED — baseline properties hold and the broken model was rejected.\n'
fi
exit "$overall"
