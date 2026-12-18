#!/usr/bin/env bash
# Typecheck and simulate specs/room.qnt; fail on any unexpected verdict.
set -euo pipefail
cd "$(dirname "$0")/.."
QUINT=(npx -y @informalsystems/quint@0.35.0)
OPTS=(--max-steps=30 --max-samples="${SAMPLES:-10000}" --seed=1)
SPEC=specs/room.qnt

"${QUINT[@]}" typecheck "$SPEC"

fail=0
check() { # expected main invariant
  local expected=$1 main=$2 inv=$3 out verdict
  out=$("${QUINT[@]}" run "$SPEC" --main="$main" --invariant="$inv" "${OPTS[@]}" 2>&1 || true)
  verdict=$(grep -oE '^\[(ok|violation)\]' <<<"$out" | head -1 | tr -d '[]')
  printf '%-10s %-18s %-26s %s\n' "$expected" "$main" "$inv" "${verdict:-error}"
  if [[ "$verdict" != "$expected" ]]; then fail=1; fi
}

for m in correctRelayAlarm correctIgnoreLazy correctIgnoreOff; do check ok "$m" safety; done
check violation bugRelay ignoreNoClientFrames
check violation bugSend failedSendNoStarve
check violation bugDeleteAlarm syncLeavesAlarm
check violation bugRearm noRearmWhenEmpty
check violation bugCloseReply peerClosesAnswered
check violation bugSendNoClose failedSendClosed
check violation bugGreetNoClose greetFailureCloses
check violation bugFixedBound settles
check violation bugOneStep settles
for w in witnessFailWithDelivery witnessStaleClosed witnessWakeWithSockets witnessClientRelayed witnessAlarmSendsToStale witnessLateGreetFailure; do
  check violation correctRelayAlarm "$w"
done
check violation correctIgnoreLazy witnessStaleClosed
check violation correctIgnoreLazy witnessLazyUnbounded

exit "$fail"
