# Spotify via Soloist: server setup

The bot plays Spotify through Spotify Soloist, Spotify's official headless
Connect client, when `config.json` has `"spotifyPlaybackBackend": "soloist"`.
Soloist renders into a PulseAudio null sink. The bot captures the sink's
monitor with `parec` (`src/music/soloist-playback.ts`).

These files are the installed copies. The tree mirrors where they go:

| File | Installed at |
|---|---|
| `systemd/tsbot-pulse.service` | `/etc/systemd/system/` |
| `systemd/tsbot-soloist.service` | `/etc/systemd/system/` |
| `systemd/tsbot-soloist.service.d/onfailure.conf` | `/etc/systemd/system/tsbot-soloist.service.d/` |
| `systemd/tsbot-soloist-update.{service,timer}` | `/etc/systemd/system/` |
| `systemd/teamspeak-music-bot.service.d/soloist.conf` | `/etc/systemd/system/teamspeak-music-bot.service.d/` |
| `sbin/tsbot-soloist-update` | `/usr/local/sbin/` (mode 755) |

Prerequisites:
- packages `pulseaudio` and `pulseaudio-utils`
- system user `tsbot-audio`
- Soloist unpacked in `/opt/soloist`
- `/var/lib/tsbot-soloist` and `/var/cache/tsbot-soloist`, owned by `tsbot-audio`, mode 700

The data dir holds the Soloist API key (`soloist setup-api-key`) and the paired
Spotify session. Pairing needs a Spotify app on the same LAN that selects the
device once.

After changing a unit, run `systemctl daemon-reload`. Then restart
`tsbot-pulse`, which also restarts `tsbot-soloist`. The bot reconnects to
Soloist and resumes the current track where it was.

Each Soloist build stops working 90 days after it was built (exit code 10).
`tsbot-soloist-update.timer` checks for a new build every day. It installs a
new build only while nothing is playing, unless the running build is within 3
days of expiry.
