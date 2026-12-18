#!/usr/bin/env bash
# Typecheck and simulate specs/room.qnt; fail on any unexpected verdict.
set -euo pipefail
cd "$(dirname "$0")/.."
QUINT=(npx -y @informalsystems/quint@0.35.0)
SAMPLES=${SAMPLES:-10000}
SPEC=specs/room.qnt

"${QUINT[@]}" typecheck "$SPEC"

fail=0
check() { # expected main invariant [samples]
  local expected=$1 main=$2 inv=$3 samples=${4:-$SAMPLES} out verdict
  out=$("${QUINT[@]}" run "$SPEC" --main="$main" --invariant="$inv" \
    --max-steps=30 --max-samples="$samples" --seed=1 2>&1 || true)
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
check violation bugNoDedup onceDelivered
check violation bugNoRemember onceDelivered
check violation bugWipeKeys syncLeavesKeys
check violation bugWholeRound roundsMatchSteps
check violation bugKeyOnly suppressOnlyDuplicates
check violation bugLegacyDuplicate suppressOnlyDuplicates
check violation bugSwallowRefusal conflictNeverSilent
# the two key invariants are distinct: a refusal the driver swallows is not a wrong suppression
check ok bugSwallowRefusal suppressOnlyDuplicates
for w in witnessFailWithDelivery witnessStaleClosed witnessWakeWithSockets witnessClientRelayed witnessAlarmSendsToStale witnessLateGreetFailure witnessDuplicateSuppressed witnessKeyEvicted witnessConflictRefused witnessLegacyRefused; do
  check violation correctRelayAlarm "$w"
done
check violation correctIgnoreLazy witnessStaleClosed
# the keyed-broadcast action dilutes the sampler: this trace needs ~19 000 samples at seed 1
check violation correctIgnoreLazy witnessLazyUnbounded 40000

exit "$fail"
