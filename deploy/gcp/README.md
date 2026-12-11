# Vigía on Google Cloud

> **Torn down on 2026-12-11.** The VM, its disk and the NAT were deleted when the GCP credits ran out; the
> backups stay in the bucket. `provision.sh` builds it again (about 30 €/month).

The recorder, the live server and the daily brief on one small VM in Finland, in place of the Raspberry Pi. The model still runs on the home PC, reached over Tailscale; while the PC is off, the cases wait in order.

```
                    ┌──────────────── VM vigia · e2-medium · europe-north1 (Hamina) ───────────────┐
Digitraffic ──NAT──▶│ vigia-ingest ──▶ /var/lib/vigia/data ◀── vigia-server (127.0.0.1:4250)        │
 (MQTT/WSS)         │                     │   │                    │ detector · coverage · queue   │
                    │   vigia-backup ◀────┘   └──▶ vigia-heartbeat │ vigia-brief (08:00 Madrid)    │
                    └────────┼──────────────────────────┼──────────┼───────────────────────────────┘
                             ▼                          ▼          ▼
                   gs://vigia-backups-…       Cloud Logging → alert → email      Ollama on the home PC
                                                                                 (Tailscale, optional)
you ── deploy/gcp/panel.sh ── SSH over IAP ──▶ http://localhost:4250
```

The VM has no public address and the network lets nothing in except SSH through Identity-Aware Proxy, which asks for your Google account. The live panel can investigate and label, so it stays on `127.0.0.1` and is opened through a tunnel. This is not the public demo (T078).

## Day to day

```bash
deploy/gcp/panel.sh              # the live panel → http://localhost:4250
deploy/gcp/panel.sh ssh          # a shell on the VM
deploy/gcp/release.sh            # put HEAD live (checks, builds, switches, rolls back if unhealthy)
```

On the VM:

```bash
systemctl status vigia-ingest vigia-server
journalctl -u vigia-ingest -f                 # one line a minute: positions, vessels, connected
systemctl list-timers 'vigia-*'               # brief, backup, heartbeat
sudo vigia eval                               # any command of src/cli, as the services run it
sudo vigia investigate --ids 1,2 --profile local
sudoedit /etc/vigia/vigia.env && sudo systemctl restart vigia-server
```

## What is where

| On the VM | What |
|---|---|
| `/opt/vigia/releases/<time>-<commit>` | One directory per release, owned by root. The five newest are kept |
| `/opt/vigia/current` | Symlink to the release in use |
| `/var/lib/vigia/data` | `vigia.sqlite` and `raw/`: the only state |
| `/etc/vigia/vigia.env` | The application's settings ([`.env.example`](../../.env.example)). Written once, then yours |
| `/usr/local/lib/vigia/` | `activate.sh`, `backup.sh`, `heartbeat.sh` |

| Here | What |
|---|---|
| `env.sh` | Names, region and sizes, shared by every script |
| `provision.sh` | The network, the service account, the bucket and the VM. Run it again after changing `vm/` |
| `seed.sh` | One-off: the database and raw archive of a laptop to an empty VM |
| `release.sh` | A commit, live |
| `monitoring.sh` | The heartbeat metric and the email alert |
| `vm/` | What runs on the VM: units, scripts and the first `vigia.env` |

The services run as the user `vigia` with the filesystem read-only except `/var/lib/vigia`. The VM's service account can write logs, metrics and its own bucket, and nothing else in the project.

## From nothing

```bash
gcloud auth login && gcloud config set project <project>
deploy/gcp/provision.sh                  # ~4 min
deploy/gcp/seed.sh                       # optional: continue the laptop's database
deploy/gcp/release.sh
deploy/gcp/monitoring.sh you@example.com
```

Then, for the model, install [Tailscale](https://tailscale.com/download/linux/debian-trixie) on the VM, run `sudo tailscale up --hostname=vigia-gcp`, and set `VIGIA_LOCAL_URL` in `/etc/vigia/vigia.env` to the home PC's address in the tailnet.

## Releases

`release.sh` exports the commit to a clean directory, so what is not committed does not ship. It runs `bun run check`, builds the panel, and sends a 1 MB tarball. On the VM, `activate.sh` installs the runtime dependencies from the lockfile, switches the symlink, restarts both services, and waits up to a minute for the ingest to be up and `/api/meta` to answer. If they are not, it switches back to the previous release and fails.

To go back by hand:

```bash
ls /opt/vigia/releases
sudo ln -sfn /opt/vigia/releases/<id> /opt/vigia/current && sudo systemctl restart vigia-ingest vigia-server
```

A restart of the ingest costs under a minute of feed, which the health table records like any other outage of our own.

## Backups

Every night at 01:30 UTC, to `gs://vigia-backups-<project number>`:

- `db/vigia-<time>.sqlite.zst`: a consistent snapshot of the database, checked before it goes up. Kept 30 days.
- `raw/YYYY-MM-DD/HH.ndjson.gz`: the raw archive. Kept for good (about 1.5 GB a month), so it outlives the 30 days the VM keeps.

The bucket is private and keeps deleted or overwritten objects for 7 more days.

To restore on an empty VM (after `provision.sh`):

```bash
gcloud storage cp "$(gcloud storage ls gs://<bucket>/db/ | tail -1)" /tmp/
sudo systemctl stop vigia-ingest vigia-server
zstd -d /tmp/vigia-*.sqlite.zst -o /tmp/vigia.sqlite
sudo install -o vigia -g vigia -m 0644 /tmp/vigia.sqlite /var/lib/vigia/data/vigia.sqlite
sudo systemctl start vigia-ingest vigia-server
```

The same file opens on any machine with `bun run demo --db`.

## The alert

Every 5 minutes the VM writes a heartbeat to the log `vigia-heartbeat`: whether the feed delivered in the last 10 minutes, whether the API answers, and whether the disk is under 85 %. The alert *Vigía is not healthy* emails when no healthy heartbeat has arrived for 15 minutes. It watches for silence, so it also fires when the VM itself is gone.

```bash
gcloud logging read 'logName:"vigia-heartbeat"' --limit 5 --format 'value(timestamp,jsonPayload)'
```

| The heartbeat says | Look at |
|---|---|
| `ingest_ok: false` | `journalctl -u vigia-ingest -n 50`. Digitraffic down? [status.digitraffic.fi](https://status.digitraffic.fi/). The ingest restarts itself after 10 minutes without a connection |
| `server_ok: false` | `journalctl -u vigia-server -n 50` |
| `disk_ok: false` | `du -sh /var/lib/vigia/data/*`; the retention keeps 30 days |
| Nothing at all | The VM: `gcloud compute instances describe vigia --zone europe-north1-b --format 'value(status)'` |

## Cost

About 30 € a month: the VM (~25 €), its 30 GB disk (~3 €), Cloud NAT (~2 €), and cents for the bucket and the logs. A budget on the billing account, *Vigía (app=vigia)*, emails at 50, 90 and 100 % of 40 € a month, counted before credits.

To stop paying for the VM and keep everything: `gcloud compute instances stop vigia --zone europe-north1-b` (the disk still costs). To remove it all, delete in this order: the alert policy and the budget, the VM, the NAT and the router, the firewall rule, the subnet and the network, the service account, and last the bucket, once its contents are somewhere else.
