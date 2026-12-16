# Pi-Cast: handoff for the next session (updated 2026-12-08)

Pi-Cast is built and runs on the real Pi. Read `docs/DESIGN.md` first: architecture, approved design and §4 "Hardware facts and limits". Don't re-investigate anything listed there.

This note is tracked so it's on every machine the user works from (PC and laptop). **The repo is public: never put the Pi's password or other secrets in here.** The login is in Claude's memory on each machine.

## State

- `main` is pushed. Last features: radio on ◀, YouTube comments on ▼, Twitch VODs at a start position, `POST /api/play {url, start}` for Lumen, the long-running Twitch worker `bin/twitch.py`, faster casts after a phone reconnect, one retry for YouTube streams.
- **The Pi runs at full speed since 2026-12-06** (new cable: `throttled=0x0`, 1.2 GHz, 400 MHz core). Most timings in DESIGN are from 600 MHz; measure again before optimising anything CPU-bound.
- Check whether the Pi's checkout is on the pushed commit before testing (`git log -1` on the Pi).
- Not confirmed by the user on the TV yet: radio (colour loop behind it, sound) and the comment card's readability.
- Backdrops aren't in git (rendered on the PC, copied to `data/backdrops/`); the startup sound isn't either. Instagram account `picast2026`. AirPlay set up; go-librespot removed.
- **Fixed, not yet tested on the Pi (2026-12-16):** when the Wi-Fi dropped, the YouTube receiver retried with no delay (about 31,000 DNS lookups and 44,000 log lines in a 2-minute outage). Fix in the yt-cast-receiver patch and `src/cast.js`; cause, fix and the Pi test: `docs/BUG-YT-RECONNECT-STORM.md`.
- **The Pi also runs Pi-hole since 2026-12-16** (DNS for the whole home through the FritzBox; ports 53 and 8081). Don't use those ports; if a YouTube, Twitch or Instagram feature suddenly fails, check Pi-hole's query log (http://192.168.178.67:8081/admin) for a blocked domain first. A reboot of the Pi briefly takes DNS away from the whole home.

## How to work with the user

- They write casually and briefly, sometimes with typos. Answer in plain language and keep it short.
- Show the plan before writing code. **For anything visual, show rendered designs first and wait for approval.** Render 2–4 variants as PNGs on the real backdrop frame (see "Design previews"), one line each plus a recommendation; they iterate several rounds ("sleek, modern, premium").
- **Commit and push are allowed without asking**, about one commit per finished item.
- They can only test on the TV, so ask them to look when a test needs eyes on the screen. Keep a TV test on screen for at least 2–3 minutes. Say exactly what to press and what to watch for.
- They give quick visual feedback mid-task. Apply it right away.
- Check whether something is playing (`/api/status`, `"idle":true`) before taking over the TV or restarting pi-cast; ask first if it is.
- Preferences: lowercase `pi-cast` everywhere it's shown; Aurora is the only style; German is fine as the UI language.

## Hardware and access

- Raspberry Pi 3 Model B (1 GB), Raspberry Pi OS Lite 64-bit (Trixie, mpv 0.40, Node 22, Python 3.13), HDMI to a DYON Smart 40 Pro (1080p). The Pi is at `192.168.178.67`; the repo is at `~/Pi-Cast` and runs as `picast.service`. SSH user `admin`; the password (also for sudo) is in Claude's memory, not here. It was changed on 2026-12-08 after the old one had been pushed. Host key: ED25519 `SHA256:cuKwMdXqyJoXhF9gTRcrcXKCFoIQcJIUcYVchEOMcFo`.
- Logging in non-interactively from Windows, in the **Bash** tool:
  - With PuTTY installed: `plink`/`pscp` with `-batch -pw <pw> -hostkey "SHA256:cuKw…"`. `pscp` takes `-q`, `plink` doesn't.
  - Without PuTTY: Git's OpenSSH with an askpass script in the scratchpad (`printf '#!/bin/sh\necho <pw>\n' > askpass.sh; chmod +x askpass.sh`), then `SSH_ASKPASS=<path> SSH_ASKPASS_REQUIRE=force DISPLAY=x ssh -o PubkeyAuthentication=no admin@192.168.178.67 '<cmd>' < /dev/null`; `scp` the same way. Delete the script afterwards.
  - sudo: `echo '<pw>' | sudo -S -p "" <cmd>`.
- To test without committing: copy changed files with `pscp`/`scp` into `~/Pi-Cast/...` and run `sudo systemctl restart picast`. Afterwards, sync the Pi's checkout to the pushed commit: `git stash -u -q && git pull --ff-only && git stash drop`. After a dependency change run `npm install --omit=dev` on the Pi.
- Wait for `yt-dlp worker ready` in the log after a restart before calling the API.
- Start something without the phone: `curl -XPOST -H 'Content-Type: application/json' -d '{"url":"..."}' localhost:8080/api/play`; `/api/stop`; `/api/tv/key` with `{"key":"ok"}` (also up/down/left/right/back). Settings: `curl -XPUT ... -d '{"language":"de"}' localhost:8080/api/settings`.
- mpv IPC socket: `/tmp/picast-mpv.sock`. No `socat` on the Pi: write small Node scripts (`net.createConnection`) for IPC tests, copy them to `/tmp/*.mjs`, and delete them afterwards. Overlays from a test client vanish when it disconnects. For mpv's verbose log at runtime, set the properties `msg-level` (`all=v`) and `log-file`.
- To use the TV for a raw mpv or `cec-client` test, stop the app first (`sudo systemctl stop picast`) and start it again afterwards. Only one `cec-client` can use the adapter.
- Stockfish is at `/usr/games/stockfish` (not on the service PATH). Never run load tests on the Pi while something might play: one made a cast take 28 s and dropped YouTube's lounge session.

## Pitfalls

- Background jobs on the Pi: start them with `(setsid sh -c "..." < /dev/null > log 2>&1 &)`, otherwise plink hangs or exits 128. Don't start a second timed test before the first has finished (wait with `while pgrep -x timeout ...`).
- `pkill -f` / `kill $(pgrep -f ...)` with a pattern that's also in the plink command line kills the plink shell (exit 128); check with `pgrep` afterwards.
- **File edits on Windows:** Python heredocs through the Bash tool lose backslashes, which broke JS strings and regexes twice. For edits with backslashes, use the Edit/Write tools. Python edits: open files with `encoding='utf-8', newline=''`, and don't `print()` non-ASCII.
- **Copying big files:** copy to a temp name and rename only after a size check (a reboot once left a partial .mp4 in `data/backdrops/`).
- The auto-mode classifier blocks: downloading and running binaries from the internet on the Pi (even after "approved" in chat; apt works, and so does a command the user pasted themselves); `git checkout -- .` (stash works); stopping pi-cast unless the stop is conditional on `/api/status` idle in the same command.
- On this German Windows `netstat` says "ABHÖREN", not "LISTENING".

## Design previews

- `node scripts/preview-tv.js <dir> <ffmpeg>` renders every scene in `scripts/tv-scenes.js` on a flat background.
- For realistic previews, composite on a frame of the real backdrop clip: `ffmpeg -ss 8 -i data/backdrops/<key>.mp4 -frames:v 1 bg.png`, then `ass=<file>.ass:fontsdir=fonts`. The key comes from `backgroundClip(look(settings), { card })`. For variants, copy `src/` to the scratchpad and change the copy, so the repo stays clean until a design is chosen.
- `overlay-add` bitmaps (thumbnails, the AirPlay cover) draw above all ASS, so composite them last.
- Phone previews: serve `public/` from a scratch express harness, screenshot with headless Chrome (`--window-size=390,…` and `html,body{width:390px}`). The Read tool caches images by path: save each re-render under a new name.

## Open work (ask which)

- **YouTube browser on the TV** (planned with the user on 2026-12-14): `docs/YOUTUBE-BROWSER.md`. With their Google login, usable with the Apple TV remote in Control Center, and a quick menu (ⓘ) for the favourites, because that remote has no colour keys. Start with the login spike.
- **Sound system on infrared** (2026-12-14): `docs/SMART-HOME.md` §8a. Waits for the IR set the user ordered.

- **Smart home** (planned with the user on 2026-12-08): `docs/SMART-HOME.md`. The first bulb works locally (tested from the PC on 2026-12-11, results in §2.1; key and IP in `data/tuya/` on the PC, they change when the bulb is paired again at home). Fades (DP 28 gradient) and the plug are tested too. Next: build `bin/lights.py` and `src/lights.js`.

- Ideas and bigger items: DESIGN §5 (faster YouTube start, Twitch chat now that power is fixed, party games, profiles, AirPlay mirroring, a smart lamp with a local API).
- Radio station logos (radio-browser has `favicon` URLs; the tiles show initials).
- Instagram polish: fetch the next Reel ahead; a QR code on the TV that opens `#instagram` when logged out; feed and Stories.
- Web app: show AirPlay in the remote card; translate server errors (`web.js`).
- The black flash when the settings panel closes (DESIGN §4.3); a custom accent has no loop clip; emoji in titles draw as boxes (no emoji font), maybe strip them.
- Chess level 1 may be too careful for a real beginner; the user may want the levels retuned.
- Overlay overflow: every overflow writes a snapshot to `data/osd-overflow/` on the Pi; replay with `node scripts/check-osd.js <file>` (app stopped). None seen since 2026-10-25.

## When done

- Update `docs/DESIGN.md` (§2 screens, §3 architecture, §4 hardware findings, §5 open work) and the README (keep the key table current).
- Run `npm run check` locally and `scripts/check-osd.js` on the Pi (app stopped) after any TV layout change. Add new screens to `scripts/tv-scenes.js`.
- Sync the Pi's checkout to the pushed commit.
