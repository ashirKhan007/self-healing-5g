# Self-healing 5G

Your phone shows full signal, but nothing loads. You toggle airplane mode and it works again. This project makes the network do that by itself.

It runs next to an [Open5GS](https://github.com/open5gs/open5gs) 5G core on Kubernetes, finds phones that lost their internet, and has the core reconnect them.

**[Watch a recorded run in 3D](https://ashirkhan007.github.io/self-healing-5g/)**, with and without the watcher. Nothing to install.

[![The 3D screen during a recorded run](docs/screen.png)](https://ashirkhan007.github.io/self-healing-5g/)

## The problem

When parts of the core restart, Kubernetes shows every pod as healthy again. The phones are still registered and still have full signal. Their data goes nowhere, and nothing raises an alarm.

I reproduced two ways this happens on Open5GS 2.8.0:

| What broke | Why the phone stays offline |
|---|---|
| The UPF pod was replaced | The tower keeps sending data to the old pod's IP address |
| The SMF and UPF pods were replaced together | The SMF has forgotten the phone's session, while the AMF still lists it |

## Results

Two simulated phones loaded a web page over and over while I killed the pods. Three runs of each case, each watched for 150 seconds.

| What was killed | Without the watcher | With the watcher |
|---|---|---|
| SMF and UPF, UPF address fixed | never came back (3 of 3) | back in 12 to 14 s (3 of 3) |
| UPF, address not fixed | never came back (3 of 3) | back in 37 to 39 s (3 of 3) |

These are from [this CI run](https://github.com/ashirKhan007/self-healing-5g/actions/runs/51944812578). The times come from the phones' own web requests, not from the watcher. A check takes one to three seconds, so each time can be off by about that much.

**You may not need the watcher for the UPF case.** One setting, `upf.config.upf.gtpu.advertise=open5gs-upf-gtpu`, makes the UPF give the tower a fixed address. With it, a phone came back in about 10 s on its own (one run). Set it first. It does not help when the SMF is lost too, and that is what the watcher is for.

## How it works

Every two seconds the watcher compares three lists:

1. phones the AMF says are online (`/ue-info`)
2. sessions the SMF knows about (`/pdu-info`)
3. the UPF pods that are really running (Kubernetes API)

If they disagree about a phone three times in a row, it sends the AMF the standard notice that makes a phone register again (`dereg-notify`, reason `REREGISTRATION_REQUIRED`). Then it checks that the lists agree.

It is careful on purpose:

- It can only read from Kubernetes. It cannot restart or change anything there.
- If it cannot read one of the lists, it does nothing. No answer is never taken as "phone is gone".
- It waits for the core to be ready before it sends a phone back to it.
- It reconnects at most 20 phones at a time.
- After two failed tries it stops and marks the phone as needing a person.

My first version was too quick. It sent phones back while the SMF was still restoring its link to the new UPF, and they got sessions with no path. Two of three runs failed. The drills caught it, and the wait of 15 seconds after a UPF is replaced comes from that.

## Try it

You need Open5GS on Kubernetes from the [Gradiant charts](https://github.com/Gradiant/5g-charts), with metrics on for the AMF and SMF, installed as `open5gs`.

```sh
docker build -t phone-watcher:dev -f watcher/Dockerfile .
kind load docker-image phone-watcher:dev
kubectl -n <namespace> apply -f deploy/watcher.yaml
kubectl -n <namespace> port-forward service/phone-watcher 8080
```

Open http://localhost:8080 for the live 3D screen. `/metrics` is there for Prometheus. Set `REPAIR` to `off` to only watch and report.

`drill/run.sh smf+upf service on` runs one full drill on an empty kind cluster.

## Limits

- This is a lab with two simulated phones and one simulated tower ([UERANSIM](https://github.com/aligungr/UERANSIM)). It has not run on a live operator's network.
- The watcher trusts the core's records. If the records look right but data still does not flow, it will not notice.
- Phones that are idle are left alone until they wake up.
- "Calling a person" is a log line and a metric. You connect the alert.
- The AMF call has no login in this lab. A real core protects it with TLS and tokens, which this does not support yet.

## Credits

[Open5GS](https://github.com/open5gs/open5gs), [UERANSIM](https://github.com/aligungr/UERANSIM) and the [Gradiant 5G charts](https://github.com/Gradiant/5g-charts), whose tutorial the lab values are based on. AI-assisted development.
