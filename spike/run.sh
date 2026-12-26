#!/usr/bin/env bash
# Throwaway test: does a connected phone come back after the UPF pod is replaced?
# Usage: run.sh plain|stable|poke
set -euo pipefail
CASE=$1 NS=core-5g PH=deployment/ueransim-gnb-ues
k() { kubectl -n $NS "$@"; }
online() { timeout 6 kubectl -n $NS exec $PH -- curl -4 -sf -o /dev/null --noproxy '*' --interface uesimtun0 --max-time 3 http://example.com 2>/dev/null; }
wait_online() { local e=$((SECONDS+$1)); until online; do ((SECONDS<e)) || return 1; sleep 1; done; }
info() { kubectl get --raw "/api/v1/namespaces/$NS/services/open5gs-smf-metrics:9090/proxy/pdu-info" | jq -c '.items[]|{supi,pdu:[.pdu[]|{psi,ipv4,n3,pdu_state}]}' || true; }
where() { echo "gate pod IP: $(k get pods -l app.kubernetes.io/name=upf -o jsonpath='{.items[*].status.podIP}')  gate service IP: $(k get svc open5gs-upf-gtpu -o jsonpath='{.spec.clusterIP}')"; info; }

extra=()
[[ $CASE == stable ]] && extra=(--set upf.config.upf.gtpu.advertise=open5gs-upf-gtpu)
kubectl create ns $NS
helm install open5gs oci://registry-1.docker.io/gradiantcharts/open5gs --version 2.4.1 -n $NS -f values/open5gs.yaml "${extra[@]}" >/dev/null
k rollout status statefulset/open5gs-mongodb --timeout=6m
k wait deployment --all --for=condition=Available --timeout=8m
sleep 10
helm install ueransim-gnb oci://registry-1.docker.io/gradiantcharts/ueransim-gnb --version 0.2.6 -n $NS -f values/ueransim.yaml >/dev/null
k wait deployment --all --for=condition=Available --timeout=5m
wait_online 60 || { k rollout restart $PH; k rollout status $PH; sleep 5; wait_online 120; }
echo "== before"; where
k get pods -l app.kubernetes.io/name=upf -o name | head -3
old=$(k get pods -o name | grep upf); echo "== kill $old"
t0=$(date +%s); k delete $old --wait=false
state=on; last=$t0
poked=""
while (( $(date +%s) - t0 < 150 )); do
  s=$(($(date +%s)-t0))
  if online; then n=on; else n=off; fi
  [[ $n == "$state" ]] || { echo "[$s s] phone $n"; state=$n; }
  if [[ $CASE == poke && -z $poked && $s -ge 30 ]]; then
    poked=1; echo "[$s s] asking the core to reconnect every phone"; where
    for ref in 1 2; do k exec $PH -- curl -s --http2-prior-knowledge -o /dev/null -w "ref $ref: HTTP %{http_code}\n" -X POST -H 'content-type: application/json' -d "{\"resourceUri\":\"http://pcf/npcf-smpolicycontrol/v1/sm-policies/$ref\",\"cause\":\"UNSPECIFIED\"}" "http://open5gs-smf-sbi:7777/nsmf-callback/v1/sm-policy-notify/$ref/terminate" || true; done
  fi
  sleep 1
done
echo "RESULT $CASE: phone is $state after 150 s"
echo "== after"; where
k exec $PH -- ip -br addr || true
for d in open5gs-smf open5gs-upf ueransim-gnb-ues ueransim-gnb; do echo "::group::$d"; k logs deployment/$d --tail=70; echo "::endgroup::"; done
