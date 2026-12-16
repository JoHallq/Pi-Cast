# Bug: the YouTube receiver retries in a tight loop when the network drops

Found 2026-12-16 while setting up Pi-hole on the Pi. **Fixed the same day** (see "The fix" at the end). Tested on the PC with a simulated outage; **not yet tested on the Pi** with a real one.

## What happened

The FritzBox was restarted at about 20:52. The Pi lost Wi-Fi for about two minutes, and pi-cast's YouTube receiver (`yt-cast-receiver`) went into a loop with no delay:

- **About 31,000 DNS lookups of `www.youtube.com` in two minutes** (15,608 A + 15,604 AAAA), up to about 180 per second. This went from 20:52:57 until the Wi-Fi was back at 20:54:58, then stopped by itself.
- **About 44,000 log lines** in `journalctl -u picast` in those two minutes. journald suppressed another ~68,000 ("Suppressed 26360 messages from picast.service" every 30 s).
- pi-cast didn't crash (`NRestarts=0`) and recovered on its own once the network was back. Nothing played at the time.

Timeline, from `journalctl -u NetworkManager`:

| Time | Event |
|---|---|
| 20:52:29 | `dhcp4 (wlan0): restarting`, supplicant disconnected |
| 20:52:44 | `link timed out`, `ssid-not-found`, NetworkManager DISCONNECTED |
| 20:52:57 | receiver: `RPC connection error: fetch failed`, `Retrying 1 / 3`, then the loop starts |
| 20:54:58 | NetworkManager reconnects to the Wi-Fi; the lookups stop the same second |

## Why the lookups went to 127.0.0.1

The Pi also runs Pi-hole since 2026-12-16 (port 53, web UI on 8081). The Pi itself normally resolves through the FritzBox (`/etc/resolv.conf`: `nameserver 192.168.178.1`). While NetworkManager had no lease, it took the nameserver out of `resolv.conf`, and glibc falls back to `127.0.0.1` when there is none. So the lookups landed in the Pi's own Pi-hole, which logged them "from 127.0.0.1" and rate-limited them (`RATE_LIMIT 127.0.0.1 1000/60`). Pi-hole only made the storm visible: without Pi-hole the same loop runs, its lookups simply fail without being logged.

## The loop in yt-cast-receiver

Version 2.1.0, with the project's patch `patches/yt-cast-receiver+2.1.0.patch`. Line numbers are from `node_modules/yt-cast-receiver/dist/lib/app/` on the Pi. Both receivers loop, YouTube and YouTube Music; the log names "(YouTube Music)".

Errors repeated thousands of times a minute, from `journalctl -u picast --since "2026-12-16 20:52:20" --until "2026-12-16 20:56:30"`:

1. `RPCConnection.js:84`: `RPC connection error: fetch failed`, `Retrying n / 3`. After 3 retries the session ends.
2. `Session.end()` (`Session.js:224`, src `Session.ts:300`) sends `LoungeScreenDisconnected` (`Session.js:238`) and restarts the task queue (`Session.js:239`).
3. That send fails: `IncompleteAPIDataError: Missing data required to construct query string from bind params { missing: [ 'loungeIdToken', 'SID', 'gsessionid' ] }` (src `BindParams.ts:175`, via `Session._Session_doSendMessage`, `Session.ts:592`). After a failed session these values are gone, so this can never succeed.
4. `Caught error refreshing lounge token: (TypeError) Cannot read properties of undefined (reading 'removeAllListeners')` (src `Session.ts:349`, `_Session_refreshLoungeToken`; compare `Session.js:375` `oldRPC.removeAllListeners()`). The refresh runs with no RPC connection and throws.
5. Something (`Session.js:184` / `Session.js:494` call `_Session_refreshLoungeToken().catch(...)`) starts it again right away. Every attempt does a fetch to `www.youtube.com` (lounge API), so every attempt costs a DNS lookup. There is no backoff anywhere in this path.

## What the fix should do

- **Back off** on reconnect and token refresh, e.g. 1 s, 2 s, 4 s … up to about 60 s, and reset after a success. Two minutes of outage should cost dozens of attempts, not tens of thousands.
- **Don't send `LoungeScreenDisconnected` without a lounge token/SID.** Skip it, or end the session silently, instead of putting a message in the queue that can never be sent.
- **Guard `oldRPC.removeAllListeners()`** in the lounge token refresh (`oldRPC?.`), or don't refresh while there is no RPC connection.
- **Optional:** wait for the network before retrying (e.g. one cheap DNS/HTTP check with its own backoff), and log a repeated error once with a count instead of every time.
- Do it in `patches/yt-cast-receiver+2.1.0.patch` (patch-package), as the earlier receiver fixes were. Check the upstream repo (patrickkfkan/yt-cast-receiver) for a newer version that already fixes this first.

## How to test

1. Check that nothing plays (`/api/status`, `"idle":true`).
2. Take the Wi-Fi away for about 2 minutes. Over SSH that cuts your own connection, so run it in the background: `sudo sh -c 'nmcli radio wifi off; sleep 120; nmcli radio wifi on' &`. Or simply restart the FritzBox.
3. Afterwards:
   - Count lookups: `sudo grep -c "www.youtube.com from 127.0.0.1" /var/log/pihole/pihole.log`, before and after.
   - Count log lines: `journalctl -u picast --since "-5min" | wc -l` and look for "Suppressed … messages".
   - Then check that casting from the YouTube app still works without re-pairing.

Before the fix: about 31,000 lookups and 44,000 log lines for a 2-minute outage. After it: well under 100 of each.

## The fix (2026-12-16)

No newer upstream version existed (2.1.0 is the latest on npm), so the fix is in `patches/yt-cast-receiver+2.1.0.patch` and `src/cast.js`.

The real loop: when a lounge token refresh failed, `begin()` ended the session (it doesn't throw while refreshing), but `_Session_refreshLoungeToken` then set the session back to RUNNING and restarted the task queue. The queued `LoungeScreenDisconnected` then failed (no token), and its `onError` started the next refresh, at once and forever.

- `RPCConnection`: the 3 reconnect retries wait 1 s, 2 s, 4 s (cut short by `close()`).
- `Session.end()`: sends `LoungeScreenDisconnected` only when the bind params are complete.
- `_Session_refreshLoungeToken`: does nothing on a session that's ending; if `begin()` ended the session, it throws instead of setting it back to running; `oldRPC?.`.
- `SendMessageTask.onError`: on an ending session the message is given up on instead of starting a refresh, so `end()` can finish and the receiver terminates.
- `Session.begin()`: a *connection* error while getting the lounge token no longer throws away the stored screen Id (a fresh one would unpair every device).
- `src/cast.js`: after the receiver terminates, it's restarted at 15 s, 30 s, 60 s …; capped at 60 s for network errors (10 min still for YouTube errors), so casting is back within a minute of the network.

Simulated 2-minute outage on the PC (real YouTube; `fetch` failing and the RPC streams cut): **21 fetches and 33 log messages** during the outage, and the receiver was back 56 s after the network, with the same screen Id. The Pi test in "How to test" above is still to do.
