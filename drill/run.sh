#!/usr/bin/env bash
# Break the 5G core on a fresh cluster and time how long real traffic from the phones stays dead.
# Usage: drill/run.sh <kill> <address> <repair>
#   kill: upf | smf+upf    address: pod | service (what the UPF tells the tower)    repair: off | on
set -euo pipefail
KILL=$1 ADDR=$2 REPAIR=$3 NS=core-5g PH=deployment/ueransim-gnb-ues WATCH=${WATCH:-150}
OUT=results; mkdir -p $OUT
k() { kubectl -n $NS "$@"; }
online() { timeout 6 kubectl -n $NS exec $PH -- curl -4 -sf -o /dev/null --noproxy '*' --interface "uesimtun$1" --max-time 2 http://example.com 2>/dev/null; }
both() { online 0 & local a=$!; online 1 & local b=$! rc=0; wait $a || rc=1; wait $b || rc=1; return $rc; }
wait_both() { local e=$((SECONDS+$1)); until both; do ((SECONDS<e)) || return 1; sleep 1; done; }

extra=()
[[ $ADDR == service ]] && extra=(--set upf.config.upf.gtpu.advertise=open5gs-upf-gtpu)
kubectl create ns $NS
helm install open5gs oci://registry-1.docker.io/gradiantcharts/open5gs --version 2.4.1 -n $NS -f values/open5gs.yaml "${extra[@]}" >/dev/null
k rollout status statefulset/open5gs-mongodb --timeout=6m
k wait deployment --all --for=condition=Available --timeout=8m
sleep 10
helm install ueransim-gnb oci://registry-1.docker.io/gradiantcharts/ueransim-gnb --version 0.2.6 -n $NS -f values/ueransim.yaml >/dev/null
k wait deployment --all --for=condition=Available --timeout=5m
wait_both 60 || { k rollout restart $PH; k rollout status $PH; sleep 5; wait_both 120; }

sed "s/name: REPAIR, value: \"on\"/name: REPAIR, value: \"$REPAIR\"/; s/MAX_IN_FLIGHT, value: \"20\"/MAX_IN_FLIGHT, value: \"${MAX_IN_FLIGHT:-20}\"/" deploy/watcher.yaml | k apply -f - >/dev/null
k rollout status deployment/phone-watcher --timeout=2m
sleep 10 # a few quiet looks first: it must not touch healthy phones
[[ $(k logs deployment/phone-watcher | grep -c '"type":"\(fault\|repair\)"') == 0 ]] || { echo "watcher acted on a healthy network"; k logs deployment/phone-watcher; exit 1; }

old=$(k get pods -o name | grep -E "open5gs-(${KILL/+/|})-")
echo "== kill" $old
t0=$(date +%s%3N); k delete $old --wait=false
state=on back=null log='[]'
while now=$(( $(date +%s%3N) - t0 )); (( now < WATCH*1000 )); do
  if both; then n=on; else n=off; fi
  if [[ $n != "$state" ]]; then
    at=$(( $(date +%s%3N) - t0 )); state=$n; echo "[$((at/1000)) s] phones $n"
    log=$(jq -c --arg s $n --argjson at $at '.+[{at:$at,state:$s}]' <<<"$log")
    if [[ $n == on ]]; then back=$at; else back=null; fi
  fi
  sleep 1
done
name="$KILL-$ADDR-$REPAIR-${RUN:-1}"
jq -n --arg kill "$KILL" --arg address $ADDR --arg repair $REPAIR --argjson run "${RUN:-1}" --argjson t0 $t0 --argjson back $back --argjson watched $((WATCH*1000)) --argjson phones "$log" \
  '{kill:$kill,address:$address,repair:$repair,run:$run,killed_at:$t0,watched_ms:$watched,back_online_ms:$back,phones:$phones}' | tee "$OUT/$name.json"
kubectl get --raw "/api/v1/namespaces/$NS/services/phone-watcher:8080/proxy/history" > "$OUT/$name.history.json"
echo "== watcher"; k logs deployment/phone-watcher
# The log is the one place every reader of a run can reach, so the recording goes there too.
echo "== recording $name"; gzip -9c "$OUT/$name.history.json" | base64 -w 4000; echo "== end recording"
if [[ $REPAIR == on && $back == null ]]; then
  for d in open5gs-amf open5gs-smf ueransim-gnb-ues ueransim-gnb; do echo "::group::$d"; k logs deployment/$d --tail=600 | grep -v "Uplink data failure"; echo "::endgroup::"; done
fi
[[ $REPAIR == off || $back != null ]]
