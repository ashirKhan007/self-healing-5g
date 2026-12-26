#!/usr/bin/env bash
# Throwaway test: does a connected phone come back after a core pod is replaced?
# Usage: run.sh <part> <address> <repair>
#   part: upf|smf|amf|smf+upf (which pods are killed), address: pod|service (what the UPF advertises)
#   repair: none|rejoin (30 s later, ask the AMF to have every phone register again)
set -euo pipefail
PART=$1 ADDR=$2 REPAIR=$3 CASE="$1 $2 $3" NS=core-5g PH=deployment/ueransim-gnb-ues
k() { kubectl -n $NS "$@"; }
online() { timeout 6 kubectl -n $NS exec $PH -- curl -4 -sf -o /dev/null --noproxy '*' --interface uesimtun0 --max-time 3 http://example.com 2>/dev/null; }
wait_online() { local e=$((SECONDS+$1)); until online; do ((SECONDS<e)) || return 1; sleep 1; done; }
info() { kubectl get --raw "/api/v1/namespaces/$NS/services/open5gs-smf-metrics:9090/proxy/pdu-info" | jq -c '.items[]|{supi,pdu:[.pdu[]|{psi,ipv4,n3,pdu_state}]}' || true; }
where() { echo "gate pod IP: $(k get pods -l app.kubernetes.io/name=upf -o jsonpath='{.items[*].status.podIP}')  gate service IP: $(k get svc open5gs-upf-gtpu -o jsonpath='{.spec.clusterIP}')"; info
  echo "amf sees:"; kubectl get --raw "/api/v1/namespaces/$NS/services/open5gs-amf-metrics:9090/proxy/ue-info" | jq -c '.items[]|{supi,cm_state,pdu:(.pdu_sessions // .pdu)}' || true; }

extra=()
[[ $ADDR == service ]] && extra=(--set upf.config.upf.gtpu.advertise=open5gs-upf-gtpu)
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
old=$(k get pods -o name | grep -E "open5gs-(${PART/+/|})-"); echo "== kill" $old
t0=$(date +%s); k delete $old --wait=false
state=on; last=$t0
poked=""
while (( $(date +%s) - t0 < 150 )); do
  s=$(($(date +%s)-t0))
  if online; then n=on; else n=off; fi
  [[ $n == "$state" ]] || { echo "[$s s] phone $n"; state=$n; }
  if (( s >= 30 )) && [[ -z $poked ]]; then
    poked=1; echo "[$s s] phone is $state"; where
    if [[ $REPAIR == rejoin ]]; then
      for supi in imsi-999700000000001 imsi-999700000000002; do
        k exec $PH -- curl -s --http2-prior-knowledge --max-time 5 -w " $supi: HTTP %{http_code}\n" -X POST -H 'content-type: application/json' \
          -d '{"deregReason":"REREGISTRATION_REQUIRED","accessType":"3GPP_ACCESS"}' "http://open5gs-amf-sbi:7777/namf-callback/v1/$supi/dereg-notify" || true
      done
    fi
  fi
  sleep 1
done
echo "RESULT $CASE: phone is $state after 150 s"
echo "== after"; where
k exec $PH -- ip -br addr || true
for d in open5gs-amf open5gs-smf open5gs-upf ueransim-gnb-ues ueransim-gnb; do echo "::group::$d"; k logs deployment/$d --tail=70; echo "::endgroup::"; done
