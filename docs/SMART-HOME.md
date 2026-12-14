# Smart home (planned)

The Pi as the hub for the flat's lights: smart bulbs in several rooms and a smart plug, controlled locally from pi-cast (web app, TV, iPhone Shortcuts) with no cloud in the loop. **Status (2026-12-11): one set of bulbs and an LSC plug bought; the first bulb works locally (§2.1), tested from the PC on another Wi-Fi while away from home. Nothing built in pi-cast yet.** Decisions here come from talks with the user; open points are marked.

Hardware limits from DESIGN §4 still apply: a Pi 3 (1 GB RAM, 1.2 GHz since the power fix) that also plays video, so no Home Assistant or Zigbee stack next to pi-cast. The lights become part of pi-cast instead.

## 1. Hardware

- **Bulbs:** Action "LSC Smart Connect Smarte LED-Leuchtmittel" (art. 3208075), a set of 3 for 12,95 €: E27, 8 W, 700 lm, colour plus tunable white, dimmable, Wi-Fi (2.4 GHz only). Plan: two sets, six bulbs.
- **Smart plug** for the fairy lights in the hall: an LSC Smart Connect plug (same Tuya setup as the bulbs) or a Shelly Plug S (open local HTTP API, no key, sturdier; costs more). **Decided: the LSC plug** (bought 2026-12-11, not paired yet).
- **Buy one set first** and test local control from the Pi before buying the second (§2: some newer LSC models have quirks).

| Room | Lights |
|---|---|
| Living room | ceiling lamp, floor lamp (its own switch stays on) |
| Kitchen | 1 bulb |
| The user's room | 2 bulbs |
| Hall | 1 bulb (recommended over the bathroom, see §4), fairy lights on the smart plug |

The flatmate's room isn't part of it.

## 2. Local control (Tuya)

LSC Smart Connect devices are Tuya devices.

1. **Pair once** with the LSC Smart Connect or Tuya Smart / Smart Life app (2.4 GHz Wi-Fi).
2. **Get each device's `local_key` once** from the Tuya cloud: a free Tuya IoT developer account and tinytuya's setup wizard (`python -m tinytuya wizard`), which also scans the LAN for the devices' IPs and protocol versions.
3. **From then on the Pi talks to them directly** over the LAN (Tuya protocol, TCP 6668, encrypted with the local key), with the Python library tinytuya.
4. **Re-pairing or resetting a device gives it a new key**: get it again.
5. Optional: block the devices' internet access in the Fritzbox, so they only work locally.

### 2.1 The first bulb (tested 2026-12-11)

- **Setup:** paired with the **Smart Life** app (Volcano Technology), not the LSC app: the Tuya IoT platform links Smart Life / Tuya Smart accounts by QR code, the LSC app's usually not. Cloud project "Smart Home", data center Central Europe, default API services (IoT Core with the free basic pack + Authorization Token Management; the IoT Core trial has to be renewed now and then, which matters only for the wizard). Then `python -m tinytuya wizard -key … -secret … -region eu -yes` in `data/tuya/` fetched the key; `devices.json` there holds id, key, IP, version and the datapoint mapping, `tinytuya.json` the cloud credentials (both git-ignored). The bulb is moving to the home Wi-Fi: pair again there, then run the wizard again (new key, new IP; the device id changes on every pairing too).
- **Model:** "LSC SMART GLS A60", **protocol 3.5**, which tinytuya 1.21 handles.
- **Datapoints:** 20 `switch_led`; 21 `work_mode` (white / colour / scene / music); 22 `bright_value_v2` 10–1000; 23 `temp_value_v2` 0–1000 (warm → cold); 24 `colour_data_v2` as hex `HHHHSSSSVVVV` (h 0–360, s and v 0–1000); 25 `scene_data_v2` (scenes with jump/gradient units and durations); 26 `countdown_1` (s); 27 `music_data`; 28 `control_data` (direct/gradient); 33 `power_memory`; 34 `do_not_disturb`.
- **Speed:** a command takes 10–70 ms over a persistent connection; 20 commands a second were accepted without drops. A reply carries the bulb's previous state report, not the value just sent: read state with `status()` or track it in software.
- **Smoothing:** the bulb fades every change by itself (well under a second), so a plain jump looks good. The scene mode's durations (DP 25 gradient units) make no visible difference: always the same short fade.
- **Fades: DP 28 `control_data` in gradient mode, 10 steps a second, on a perceptual curve.** Tested 2026-12-11, step by step with the user watching:
  - DP 22 brightness steps look steppy, at any rate from one step every 2 s to 4 a second (12 units a step); smooth only with 1-unit steps (1 % → 20 % in 20 s), and a perceptual curve over the full range is still blocky in the middle.
  - DP 28 in direct mode: blocky.
  - **DP 28 in gradient mode with the curve `10 + 990·x^2.2`: smooth**, up and down, in 20 s, 10 s and 5 s (5 s looked good). 20 steps a second looked the same as 10.
  - Format of DP 28: a hex string, 1 digit mode (0 direct, 1 gradient), then 4 digits each for h, s, v, bright, temp. White: h = s = v = 0, e.g. `1` `0000` `0000` `0000` `01f4` `0000` = 50 % warm. DP 28 is a live channel (the app's slider): it changes the light without updating the stored DP 22, so set DP 22 to the target at the end of a fade.
  - Sent with `nowait` over one persistent connection; 80 fast DP 22 commands once stalled the next confirmed command for ~30 s (retries), so the worker should send fades without waiting for replies and resync with `status()` afterwards.
- **Lowest brightness:** 1 % (10) in white and in colour (v 10) is dim but clearly on, "a little light", far from dark. Matches §4's "faintly on" for the wake-up light; "nearly off" isn't possible.
- **Still to check:** the power-on behaviour after the wall switch (DP 33); colour and colour-temperature fades over DP 28 (likely the same).
- **The plug** ("LSC Power Plug EU incl. Power meter", protocol 3.5) works locally too: DP 1 on/off, 9 countdown, 17 energy (kWh, scale 3), 18 current (mA), 19 power (W, scale 1), 20 voltage (V, scale 1), 38 state after a power cut (`memory` now), 41 child lock.

Keys are secrets: they go in `data/` (not in git), never in this repo.

## 3. Presence: who's home

Two people live in the flat, each with an iPhone. "Someone home" = at least one phone on the Wi-Fi; "away" = both gone. The router is a Fritzbox.

- **Each iPhone must keep a fixed address** on this network: Settings → Wi-Fi → (i) → Private Wi-Fi Address: **Fixed**, not Rotating. Both show up with private (locally administered) MACs, which is fine as long as they're fixed.
- **Arriving:** an iPhone Shortcuts automation "when joining Wi-Fi <network>" POSTs to the Pi. That's faster than waiting for the router to notice.
- **Leaving:** the Pi asks the Fritzbox which hosts are active (TR-064, needs a Fritzbox user for pi-cast), or pings the phones itself. iPhones drop off the Wi-Fi or stop answering pings while asleep, so "away" counts only after **10–15 minutes** without the phone.
- The phones are configured by MAC in the settings (not in git).

**Built (2026-12-13)** in `src/presence.js`:
- **The Fritzbox (7430, FRITZ!OS 7.31) answers TR-064's Hosts service without a login**: `GetSpecificHostEntry` by MAC gives `NewActive`, `GetGenericHostEntry` by index the whole list. So no Fritzbox user is needed. pi-cast asks every 30 s for each phone (`http://fritz.box:49000`; `"fritzbox"` in `config.json` changes the host). No answer from the Fritzbox changes nothing; it shows as an error in the web app.
- **Away after 10 minutes unseen**; seen again: home at once. At start every person counts as home, as if just seen, so a restart isn't a leaving.
- People in `data/presence.json` (`{ people: [{ id, name, mac }] }`), added in the web app's lights view under "Zu Hause": "Handy hinzufügen" lists the devices on the Wi-Fi now (from the Fritzbox, phones first, about 4 s for 64 entries), pick one and give a name. API: `GET /api/presence`, `GET /api/presence/devices`, `POST /api/presence/person { name, mac }`, `DELETE /api/presence/person/<id>`.
- **Arriving from a Shortcut** (optional, faster than the 30 s poll): `POST /api/presence { "person": "<id or name>" }`.
- Nobody set up: always someone home, everything runs as before.
- The Fritzbox list showed many old "iPhone" and "Watch" entries with different MACs: phones on rotating private addresses. The phones to track must be on **Fixed**.

**What follows from it** (`src/index.js`, `src/lights.js`):
- **The last one leaves:** every light that's on goes off (2 s fade), playback stops, the TV goes to standby over CEC (if CEC is on). The same from a Shortcut ("alles aus", e.g. when leaving or going to bed): `POST /api/off` (2026-12-14). Lights only: `POST /api/scene/alles-aus`.
- **Nobody home:** the sunset schedule doesn't switch anything on (it wants "on" only when dark *and* someone home, so the fairy lights go off when the last one leaves and come on again on arrival after dark); the wake-up light doesn't run.
- **The first one back:** the scheduled lights (the fairy lights) come on for 30 minutes whatever the time (2026-12-14: coming home at noon did nothing, which the user wanted otherwise); after that their schedule decides again, so after dark they stay on, by day they go off. Switched off by hand meanwhile, they stay off. After dark the bulbs in the arrival room (`flur`; `arriveRoom` in `data/lights.json`) come on in AUTO too.

## 4. Rules (draft)

- **On when someone is home and it's dark.** Sunrise and sunset come from Open-Meteo, which `weather.js` already uses.
- **What someone turns off on purpose stays off** until the next arrival or the next evening.
- **The user's room follows only the user's phone**; Wi-Fi presence doesn't say which room anyone is in. (The desk lamp does, roughly: "onWith" below.)
- **Leaving:** everything off once both are away.
- **Arriving after dark:** hall bulb and fairy lights on.
- **Fairy lights:** also on a schedule (on at sunset, off at a set time). **Built (2026-12-13) as sunset to sunrise:** a device with `"schedule": "sun"` in `data/lights.json` (`PUT /api/lights/device/<id> {schedule}`, a switch in the web app) is switched on at sunset and off at sunrise at the weather place (`src/sun.js`, computed locally, checked every minute). Only the change is acted on, so switching it by hand in between holds until the next sunset or sunrise.
- **The user's room with the desk lamp ("onWith", 2026-12-14):** the desk lamp (a bulb) is on the same outlet as the user's PC, so it being online means the user is most likely in the room. A device with `"onWith": "<device id>"` in `data/lights.json` (`PUT /api/lights/device/<id> { "onWith": "<id>" | null }`; no switch in the web app yet) comes on, in AUTO, when that device comes online after dark (sunset to sunrise, someone home), and at sunset when it's online then. Set up: the room's ceiling lamp follows the desk lamp. **At sunrise it goes off**, like the fairy lights, but not while the wake-up light runs in it (the ceiling lamp is in the wake room). **The desk lamp going offline changes nothing** (the user's pick: switching off the PC isn't leaving the room for good), and switched off by hand the light stays off until the next such moment. Not counted as coming online: the first report after pi-cast or its worker starts, and coming back after less than 2 minutes offline (a Wi-Fi drop). Not on arrival: coming home with the PC outlet left on isn't being in the room.
- **Daylight curve:** neutral to cool white by day, warm and dimmer in the evening, following the sun. **Built (2026-12-13) as AUTO, on a fixed clock curve, in colour mode:** the bulbs' white mode at its warmest wasn't orange enough at night, so AUTO stays in colour mode (`DAYLIGHT` in `src/lights.js`, [hour, hue, saturation %, brightness %]: amber h 30 / s 100 / 35 % until 05:00 (h 22 / 20 % was too red and too dark), nearly white h 38 / s 20 / 100 % from 10:00 to 16:00, back to amber by 23:00; `daylight` in `data/lights.json` replaces the curve). Every bulb is **AUTO** or **MANUAL**. AUTO: every 5 minutes, when on, it moves to the curve over 60 s, and it comes on in it (from pi-cast, the app or the wall). Setting a brightness, colour or temperature makes it MANUAL (stored as `"mode": "manual"` in `data/lights.json`) until `{ "auto": true }` (device, room or `/api/lights/all`; the scene "Alles an" does it). The scene "Kino" makes the living room MANUAL. In the web app: the bulb icon at the top opens `#lights` (`public/lights.js`): scenes, then per room each light with on/off, AUTO/MANUELL and a brightness slider (moving it makes the bulb MANUELL), plugs with their power and the sunset switch. **Following the sun (2026-12-13):** a winter evening at 16:30 was still lit nearly white, so around sunset (from 30 min before to 30 min after) AUTO ramps to at least `DUSK` (amber h 32 / s 75 / 75 %), and around sunrise back again; where the clock curve is warmer (late evening, night) it wins. Sunrise and sunset come from the weather place (`src/sun.js`).
- **Wake-up light** (the user's room): 20–30 min before the alarm, from dim warm white up to bright neutral white. **Built (2026-12-13) as part of AUTO** (bulbs don't go MANUAL): `POST /api/wake` with `{ "time": "07:30" }` (also "7:30 AM", several one per line; with a date, "14.12.2026, 07:30" or ISO, that moment, refused if past) or `{ "times": [...] }` (the next one counts), only `{ "time": null }` clears (an empty time is refused: tested 2026-12-13, a shortcut variable from a branch not taken arrives empty; every request is logged as `wake: ...`); stored as `wake` in `data/lights.json`, shown and settable in the web app's lights view. **On/off (2026-12-14):** a switch in the web app and in Apple Home ("Lichtwecker"), `POST /api/wake { "enabled": false }` (or `true`, also together with a time); stored as `"wakeOff": true` in `data/lights.json`. Off, alarms still arrive and are kept (and bedtime still switches the room off), but nothing lights up; switched off while it runs, the bulbs go to AUTO's day curve. From 30 min before, each bulb in the wake room (`zimmer`; a MANUAL one is set back to AUTO) comes on at 1 % amber (h 30, s 100) and gets one long fade to h 38 / s 20 / 100 % at the alarm; held for 30 min, then AUTO's day curve again. Switched off meanwhile, a bulb stays off. **Bedtime:** when an alarm arrives more than 30 min ahead (the evening shortcut), the lights in the wake room that are on fade off over 5 s; clearing the alarm leaves them alone. The iPhone side: the user's evening shortcut (which already picks an 8-hour alarm or one an hour before the first event) sends the chosen time, or else the times of the enabled alarms from "Get All Alarms"; untested which fields that action gives. Works from the user's shortcut (2026-12-13): it sends the alarm as "13.12.2026, 11:34". Tuya bulbs may not dim very low, so the first step is "faintly on" rather than "nearly dark".

Running costs, at ~0.35 €/kWh with six 8 W bulbs: all at full brightness 14 h a day ≈ 245 kWh ≈ 85 € a year; only while home and dark (≈ 6 h) ≈ 37 €; dimmed to about half ≈ 20 €. Standby (0.3–0.5 W a bulb while "off") ≈ 7 € a year, whatever the rules.

## 5. The wall switch

A smart bulb only works while it has power, so the wall switch has to stay on.

1. **Off and on again as the fallback** (free): with the bulbs' power-on behaviour set to "on", flipping the switch off and on turns the light on even when it was turned off from the Pi, and works without the Pi or the Wi-Fi. **Works (tested 2026-12-13):** the LSC bulbs came with DP 34 `do_not_disturb` on, which keeps a bulb off when its power returns; with it off, off-and-on at the wall turns the bulb on at once in its last look. `bin/lights.py` switches it off on every connection. A heartbeat every 5 s notices the lost connection, so the Pi sees the bulb back within seconds and AUTO adjusts it. The price: after a real power cut every bulb comes on.
2. **A wireless button over a covered switch:** good buttons are mostly Zigbee (needs a USB stick and software on the Pi); battery Wi-Fi buttons from Tuya are usually cloud-only.
3. **A Shelly behind the switch** (e.g. Shelly 1 Mini in detached mode): the switch only tells pi-cast "toggle", and the lamp keeps its power. Cleanest, but it needs a neutral wire in the switch box and an electrician (230 V).

Plan: start with 1 plus the web app, the TV and Siri (a Shortcut that calls pi-cast's API, like "Send to Pi-Cast"); consider 3 if the switch gets annoying. The bathroom would suffer most from people using the switch, which is why the last bulb goes in the hall.

## 6. Living room reacts to playback

pi-cast knows what's playing, so the living room lights follow it. Only when it's dark and the lights were on; afterwards they return to the state from before. A web app setting turns it off.

| Event | Ceiling lamp | Floor lamp |
|---|---|---|
| Video starts (YouTube, Twitch) | fades out | ~10–15 % warm, or the thumbnail's main colour |
| Pause | up to ~40 % | brighter |
| Resume | back down | back down |
| Stop, end, TV off (CEC standby) | back to before | back to before |
| AirPlay music | dimmed | slowly cycles through the cover's colours, new per song |
| Radio | dimmed | the station tile's colour |
| Game night | normal | pi-cast's accent |

- The main colour comes from the thumbnail or cover pi-cast already fetches (`thumbnail.js`, `airplay.js`).
- **Not possible: real ambilight** (lights following the picture). Decoded frames go straight to a display plane in zero-copy mode, and reading them back would force the copy path that can't do 1080p (DESIGN §4.1). The bulbs also manage only a few commands a second.
- Maybe: a gentle pulse with music through the bulbs' music mode, if the first bulb has one and it's smooth enough locally. Try before promising.

## 7. Later: motion sensors

Per-room triggers (hall on when someone walks by, bathroom). The DIY version: an ESP32 with a PIR sensor (AM312 or HC-SR501) on a USB supply, posting to the Pi over Wi-Fi (ESPHome or a few lines of code). Ready-made battery Tuya motion sensors are usually cloud-only, so not those. Start with presence; add sensors where it's worth it.

## 8. Chosen extras (2026-12-08)

The user picked these from a list of ideas.

### 8.1 Lights screen on ▶

On the home screen ◀ is radio, ▲ Instagram and ▼ game night; **▶ opens the lights**. Draft, to be designed with renders first:
- The rooms as tiles, like the radio grid (DESIGN §2): name, a bulb icon in the light's current colour, "an · 60 %" or "aus".
- Above them a row of scenes: Kino, Gute Nacht, Alles aus (and "Alles an").
- Arrows move, OK toggles a room or runs a scene. Selecting a room and pressing OK again (or a second level) opens rows for brightness, white/colour and its single lamps, like the settings panel (◀ ▶ change a value).
- Back returns home. The home screen's key hints get "▶ Licht".
- Light changes from elsewhere (Siri, NFC, rules) update the screen live.

### 8.2 NFC stickers

iPhones (XS and newer) run a Shortcuts personal automation when they touch an NFC tag, and since iOS 17 it can run without asking. Stickers (NTAG213/215) cost a few cents each. Each one calls pi-cast's API (or an Apple Home scene, §8.3). Ideas:
- Front door: "Weggehen" (everything off, TV off over CEC) and "Heimkommen".
- Bed: "Gute Nacht"; tapped in the morning, light on.
- Coffee table: "Kino".
- Next to a covered wall switch: toggles that room, which softens the wall-switch problem (§5).
Both iPhones need the automations; they can be shared as iCloud links.

### 8.3 Apple Home (HomeKit)

Both flatmates have iPhones, so pi-cast shows up in Apple Home as a **HomeKit bridge**, with the library HAP-NodeJS (`@homebridge/hap-nodejs` 2.x, what Homebridge is built on). No Homebridge install: pi-cast itself is the bridge. **Built (2026-12-13)** in `src/homekit.js`; `"homekit": false` in `config.json` switches it off.

- **What's in it:** each bulb as a lightbulb (on, brightness, hue/saturation, colour temperature 140–500 mired = our 100–0), the plug as an outlet (in use above 0.5 W), one switch **"<Raum> Automatik"** per room with bulbs (on while all its bulbs are AUTO; switching it on sets them to AUTO, off to MANUAL), every pi-cast scene as a switch that runs it and flips back off after a second ("Hey Siri, schalte Kino ein"), and a switch **"Lichtwecker"** for the wake-up light on or off.
- **AUTO and MANUAL as in the web app:** on and off from Home or Siri keep a bulb in AUTO (it comes on in the time of day's look); brightness, colour or temperature make it MANUAL. Home sends hue, saturation, brightness and on as separate writes of one request; they're gathered for 40 ms and sent as one change. A light that's offline answers "Keine Antwort".
- **Names:** "<Raum> <Lampe>" ("Wohnzimmer Deckenlampe"), since several lamps share a name; once a lamp is put in its room in the Home app, the app drops the room from the tile. HomeKit can't set rooms itself: assign them once after pairing. Names changed later in pi-cast don't reach Home (Home keeps its own). A device paired again in the Tuya app gets a new id, so it shows up in Home as a new accessory.
- **Pairing:** the web app's lights view (`#lights`) shows the setup code and its QR code under "Apple Home" until paired; Home app → + → Add Accessory. `GET /api/homekit`; `POST /api/homekit/reset` (also the "Zurücksetzen" button) forgets every pairing and makes a new id and code. Identity (`identity.json`: HomeKit id, setup code, setup id) and pairings live in `data/homekit/`.
- **Network:** HAP on TCP **51826**; advertised over **Avahi** (D-Bus), which already answers mDNS on the Pi for AirPlay; HAP-NodeJS's own mDNS stack (ciao) next to it would fight it on port 5353 (it falls back to ciao where there's no Avahi, as on Windows). Seen on the LAN as `pi-cast` on `picast.local:51826` (checked 2026-12-13 with a bonjour browse on the Pi).
- **Not done, on purpose:**
  - **Adaptive Lighting** (HomeKit's own daylight curve): needs a home hub, and would fight pi-cast's AUTO.
  - **Matter** instead of HAP: Apple Home needs a home hub for any Matter device.
  - Presence and the thermometers as sensors: once those exist in pi-cast.
- **pi-cast as a TV ("Fernseher"), built 2026-12-13:** a second accessory of its own (port 51827, its own HomeKit id in `identity.json` under `tv`, the **same setup code** as the bridge), since HomeKit allows one TV per bridge and iOS wants TVs unbridged. Paired separately (the web app shows its QR code under the bridge's). It has: **power** (on: CEC "image view on" + active source, as a cast does; off: CEC standby, which the DYON only obeys with **Auto Standby switched on in its menu** (it was off: standby to the TV, broadcast standby and the Power / Power Off / Power Toggle keys were all ignored, tested 2026-12-13; with it on, `standby 0` works); the state is the TV's CEC power, or pi-cast's standby without CEC); **inputs** Startseite, Radio, Spieleabend, Instagram Reels (picking one closes the others and stops what plays, then opens it; the current one follows the TV screen); the **Control Center remote**: arrows, select, back, play/pause, rewind/fast-forward go to the same handler as the TV's remote over CEC (`remoteKey`); **volume** with the iPhone's buttons in ±5 % steps of mpv's volume, with the TV toast, and mute.
- **A home hub** (HomePod or Apple TV): **the flat has none (2026-12-08)**. Without one: control only at home on the Wi-Fi (or through the Fritzbox's WireGuard VPN), no Apple Home automations, no Adaptive Lighting, and **inviting the flatmate only works while at home, or not at all**: Apple's support note (support.apple.com/126270) says a home on the new Home architecture needs a hub to share control, and a home without the new architecture can share only while you're home, with the guest controlling only on the home Wi-Fi. If that fails, the flatmate uses the web app, Shortcuts and NFC. Rules and presence stay in pi-cast either way.
- pi-cast stays the brain: rules, playback reactions and the TV screen work without Apple Home; HomeKit is one more way to control the same lights.

## 8a. The sound system (Kenwood M-918DAB-H, 2026-12-14)

A CD/DAB+ micro system on the TV's headphone jack (LINE IN), the Pi on top of it. Its manual: it goes to standby after **15 minutes without music** in LINE IN (also in Bluetooth without a connection or playback, and in CD/USB on stop); nothing in the manual turns that off. Its USB port is for playback only (USB OUT 5 V 500 mA); Bluetooth doesn't wake it; the remote is infrared, with one standby/on toggle.

Tried and failed (2026-12-14):
- **Mains power:** in the LSC plug, switched off and on (from standby and from on): it comes up in standby, so a plug can't switch it on.
- **A keep-alive tone:** `keepAlive` in the settings (`{ hz, db }`, null off) makes `bin/sounds.py` play a sine instead of its silence while it holds the HDMI device (home screen, nothing playing). 30 Hz at −30 dBFS didn't keep it on (left at null). Untested: louder, or a higher frequency (the TV's headphone path may cut 30 Hz). It wouldn't cover a paused video (mpv holds the device then).

**Next: infrared from the Pi.** The user ordered a KY-005 transmitter + KY-022-style receiver set (sold as 5 V; both on 3.3 V, so the receiver's OUT stays at 3.3 V for the GPIO) and female–female jumpers; the transmitter goes on a 3D-printed holder right at the system's IR window. Wiring: transmitter DAT → GPIO 18 (pin 12), receiver OUT → GPIO 23 (pin 16), VCC 3.3 V (pins 17 and 1), GND (pins 14 and 6). Plan: `dtoverlay=gpio-ir-tx,gpio_pin=18` and `dtoverlay=gpio-ir,gpio_pin=23`, learn the power key with `ir-ctl -r` (probably NEC), send with `ir-ctl -S`. Power is a toggle, so pi-cast tracks the state (a second LSC plug measuring its power would tell for sure: ~5 W on, < 0.5 W standby). Then: on with the TV, a switch in the web app and Apple Home, off in `/api/off`.

## 9. In pi-cast (sketch, not designed yet)

- `bin/lights.py`: a long-running worker like `bin/twitch.py`, with tinytuya loaded; JSON lines over stdin/stdout (`status`, `set`, `scan`). CPU cost should be negligible.
- `src/lights.js`: devices, rooms, scenes, the rules (§4), fades in software if the bulbs have none; listens to `Playback`, `airplay.js`, `radio.js`, the party and CEC standby for §6.
- `src/presence.js`: Fritzbox TR-064 or ping, plus `POST /api/presence` for the Shortcut.
- Settings: devices (id, key, IP, room; in `data/`), phones, wake-up times, "lights react to playback".
- Web app: a lights section (rooms, on/off, brightness, white/colour), presence, wake-up light. **Show rendered designs first**, as for every visual change.
- TV: the lights screen on ▶ (§8.1), a new scene in `scripts/tv-scenes.js`, `check-osd.js`.
- `src/homekit.js`: the HomeKit bridge (HAP-NodeJS), mapping pi-cast's lights to accessories and back (§8.3). **Built.**
- Siri and NFC: Shortcuts calling `/api/lights/...` and `/api/scene/<name>`, or Home actions once HomeKit is there.

## 10. Open points

- Hall or bathroom for the last bulb (recommended: hall).
- The bulb's power-on behaviour after the wall switch (§2.1, §5).
- A Fritzbox user for TR-064 presence, or ping only.
- Whether the flatmate wants their phone counted (it's needed for "away").
- Whether the Home app lets the flatmate in without a home hub (§8.3: Apple says only for homes not on the new architecture, and only while at home); else they use the web app, Siri Shortcuts and NFC.
