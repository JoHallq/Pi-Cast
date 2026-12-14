# YouTube browser on the TV (plan)

**Status (2026-12-14): built, testing on the TV.** Done: the login spike (below), `src/youtube.js`, the browser (`src/ytBrowser.js`, screens `youtube*` in `scripts/tv-scenes.js`), the quick menu (`src/quickMenu.js`, `quick-menu*`), the HomeKit input "YouTube" (id 5), search and the sign-in card in the web app; `check-osd.js` passed on the Pi. Open: the user confirming that ⓘ arrives from the Control Center remote (pi-cast logs unmapped HomeKit keys at info level); the thumbnails' colours on the real TV (mpv's screenshot showed washed-out thumbnails with cyan blotches though the bitmap is correct); a test with the TV's own remote. The user decided (2026-12-14): their main account; rows "Für dich", "Abos", "Weiterschauen" (a "Suche" row first after a search from the phone); Shorts hidden; **design C** (tabs as pills at the top, a 4×2 grid of cards like the radio grid); **quick menu Q2** (a bar of eight tiles at the bottom: the four favourites, YouTube, Radio, Spieleabend, Reels).

### Spike results (on the Pi, 2026-12-14)

- **The OAuth2 TV device login works** (youtubei.js 16, `session.signIn()`), and so does refreshing the tokens (youtubei.js refreshes before a request once they expire and emits `update-credentials`).
- **The tokens only work with YouTube's TV client.** With the WEB client (youtubei.js's default) every request fails with HTTP 400 "Request contains an invalid argument". With `client_type: 'TVHTML5'` and `client: 'TV'` on each request, all work. youtubei.js can't parse the TV responses (`getHomeFeed()` etc. are WEB-only), so `src/youtube.js` reads the raw JSON: feeds are `tileRenderer`s in shelves (`contentType` `TILE_CONTENT_TYPE_VIDEO` / `_SHORTS`; ads are `adSlotRenderer`s), search results are `lockupViewModel`s (`LOCKUP_CONTENT_TYPE_VIDEO` / `_SHORT`).
- Timings on the Pi (1.2 GHz): signing in from saved tokens 0.6 s; home 1.7 s (the first page has only ~8 videos, so up to three continuation pages are fetched until 24); subscriptions 2.1 s (1.3 MB: the page carries a tab for every subscribed channel; the first tab, "Alle", is the feed); history 0.2 s; search 1.3 s. Node RSS ~110 MB for a test process.
- The subscriptions feed comes in YouTube's order ("Relevanteste", then by date). Sorting strictly by date let one busy channel fill the row, so it's kept as is.
- Tiles carry the watch progress (`percentDurationWatched`), which the cards can show as a bar.

## Goal

Browse and pick YouTube videos on the TV with a remote, without the phone's YouTube app. The design is pi-cast's own: Aurora style, the existing home screen language. Do not copy YouTube's or YouTube TV's look.

The user decided:
- **With their Google login**, so the TV shows their own home feed and subscriptions. A local channel list is not wanted as the main source. It may serve as the fallback (see step 1).
- **It must work with the Apple TV remote**, meaning the remote in the iPhone's Control Center. pi-cast is a TV accessory in Apple Home (`src/homekit.js`, `homeTv` in `src/index.js`). It must also keep working with the TV's own remote over CEC.
- **The colour keys can't be pressed on the Apple TV remote.** The four favourites (`shortcuts` setting, `playShortcut()` in `src/index.js`) need another way in (see "Remote").

## What's already there

- **Playback:** `playback.play(url)` plays any YouTube link through yt-dlp + mpv, and needs no login. Expect the same start time as today.
- **youtubei.js 16.0.1** is installed (`node_modules/youtubei.js`, pulled in by yt-cast-receiver, used in `src/cast.js`). It has search, home feed, subscriptions feed, channel pages, playlists and history, and an OAuth2 "TV" device login (`session.signIn()`, which emits `auth-pending` with a user code and verification URL, then `auth` / `update-credentials`). Add it to package.json as a direct dependency, at the same major version, instead of relying on the transitive copy.
- **Remote keys:** `remoteKey(key)` in `src/index.js` routes keys: Reels, then game night, then the radio grid, then the settings panel, then the home screen. On the home screen: ▲ Reels, ▼ game night, ◀ radio, OK the settings panel. **▶ is free.** The Control Center remote maps via `REMOTE_KEYS` in `src/homekit.js`: arrows, SELECT→ok, BACK/EXIT→back, PLAY_PAUSE, REWIND, FAST_FORWARD.
- **The TV UI** is drawn by `src/tv/` as ASS on mpv's OSD (`screens.js`, `tv.js`), plus one `overlay-add` bitmap for a thumbnail (`thumbnail.js` turns an image URL into BGRA through ffmpeg, cached in `data/thumbs/`). The radio grid (`src/radio.js` with its screen) is the closest model for a remote-driven grid. Reels shows how a full-screen mode takes over keys.
- **Apple Home inputs:** `homeTv.inputs` (Startseite, Radio, Spieleabend, Instagram Reels). Picking one in the Home app calls `setInput()`.
- **The web app** has a remote view, settings, `#lights`. Login flows for Instagram already exist (`#instagram`, `/api/instagram/login`), and are a model for a YouTube login card.

## Remote (Apple TV remote and the colour keys)

- **Opening the browser:** ▶ on the home screen; a new Apple Home input **"YouTube"** (id 5 in `HOME_INPUTS`), so it's in the Home app's input list; and an entry in the quick menu below.
- **Quick menu for the colour keys:** the Control Center remote has an **ⓘ (info) button**, which HomeKit sends as `RemoteKey.INFORMATION` (15). Map it to a new key `'info'`. **Verify first:** log every RemoteKey value received and have the user press ⓘ. The key opens a small menu on the TV with the four favourites (each with its colour dot), "YouTube" and maybe "Radio" and "Spiele". Move with ▲▼, OK starts, Back closes. With CEC the TV remote's colour keys keep working directly. If ⓘ doesn't arrive, fall back to **OK held on the home screen**, or to the settings panel: OK on the home screen opens it, so add the favourites as a row there.
- **Inside the browser:** arrows move, OK plays, Back goes up one level or closes, PLAY_PAUSE plays the focused video. Volume stays on the iPhone's volume buttons (TelevisionSpeaker).
- The Control Center remote has **no keyboard** for HomeKit TVs. Search therefore comes from the web app (below), plus an on-screen keyboard as a later extra.

## Screens (draft; render variants first)

- **Rows**, each a horizontal strip of video cards (thumbnail, title on two lines, channel · age · length): "Für dich" (home feed), "Abos" (subscriptions feed, newest first), "Weiterschauen" (pi-cast's own `recent`, plus YouTube history if it's cheap), "Suche: <query>" (when a search came from the phone). ▲▼ moves between rows, ◀▶ within a row. The page scrolls by whole rows, with no animation (Pi 3).
- **The focused card** is bigger or has an accent ring. Its full title and channel show in a band at the bottom.
- **OK on a channel name** (or a "Kanal" action) could open the channel's uploads. Keep that for v2.
- **Not logged in:** a card with the device code and `google.com/device` (or the URL the auth event gives), with a QR code like the HomeKit pairing in the web app. The same code also appears in the web app.
- **Loading and errors:** a placeholder card per row while it loads. On error, a toast, and the row stays empty with a "Nochmal" hint.

## Thumbnails on a Pi 3 (the main performance question)

- Today there is one `overlay-add` slot. mpv allows ids 0–63, so a page of about 12–16 cards could use one overlay each, **or**, better, one composited bitmap per visible page. ffmpeg can tile the downloaded thumbnails with `xstack` or `overlay` into one BGRA image placed under the ASS text. Measure both. Every `overlay-add` passes a file through mpv; a full 1920×1080 BGRA is 8 MB, so composite only the card area, or use one overlay per row.
- Use `i.ytimg.com/vi/<id>/mqdefault.jpg` (320×180, no letterbox) and scale it to the card size. Cache it in `data/thumbs/` (raise `KEEP` or give the browser its own cache with an LRU of about 200).
- Prefetch the next row while the current one shows. Draw the ASS layout at once, and let the thumbnails pop in.
- Budget to check on the Pi: a home feed fetch and parse (youtubei.js, often 1–2 MB of JSON) in under 3 s at 1.2 GHz; one page of thumbnails in under 1.5 s; memory: the Pi has 1 GB, and mpv uses about 220 MB. youtubei.js is already loaded by `src/cast.js`, so an extra Innertube instance mostly costs the parsed feeds.

## Login

- **Step 1 is a spike**, before any UI. On the Pi, with youtubei.js 16: `Innertube.create()` and `session.signIn()` (OAuth2 TV device flow). Check that the code flow completes, that `getHomeFeed()`, `getSubscriptionsFeed()` and `getHistory()` return items, and that refreshing the tokens works after an hour. Google has restricted these TV OAuth clients before (yt-dlp dropped its OAuth support in late 2024). If it fails:
  1. **Cookies:** youtubei.js accepts a `cookie` string. The user exports the youtube.com cookies once from a desktop browser and pastes them in the web app. They expire after weeks to months, so show when they stop working.
  2. **Without login:** a channel list in the web app, each channel's newest videos from its RSS feed (`https://www.youtube.com/feeds/videos.xml?channel_id=<id>`, official, no key), plus search. Tell the user before falling back: they asked for the login.
- Store credentials in `data/youtube/credentials.json` (`data/` is gitignored), never in the repo or logs. Log out in the web app: delete the file and call `session.signOut()`.
- Tell the user plainly: an unofficial client signs in to their Google account. It's read-only use, but Google could block it. Use a normal account (the user decides).

## Search from the phone

- In the web app's remote view: a search field ("Auf YouTube suchen"). `POST /api/youtube/search { q }` opens the browser on the TV with a results row first. Results come from `yt.search(q, { type: 'video' })`.
- An iOS Shortcut could call the same endpoint (dictation, for "Hey Siri, such auf pi-cast …"). Optional.

## Code layout (suggested)

- `src/youtube.js`: the Innertube session (login, refresh, feeds, search), returning plain items `{ id, title, channel, published, duration, thumb, live }`. Cache feeds for about 5 min. It emits `change` for the login state.
- `src/ytBrowser.js`: browser state (rows, focus, open or closed), `key(key)` like `radio.key()`, `open()` and `close()`, wired into `remoteKey()` before `radio.key()`.
- `src/tv/screens.js` and `tv.js`: the screen `'youtube'` (add it to `screen()`, the background list in `tv.js` render, and `scripts/tv-scenes.js`), and the thumbnail overlays.
- `src/homekit.js`: `INFORMATION` → `'info'`. `src/index.js`: the quick menu (`'info'` key), the home ▶, HOME_INPUTS.youtube, and `goHome()` closing the browser.
- `src/web.js`: `/api/youtube/status`, `/api/youtube/login` (starts the device flow, returns the code), `/api/youtube/logout`, `/api/youtube/search`.
- Web app: a YouTube card in settings (login state, code, logout) and the search field.

## Order of work

1. Spike: login and feeds on the Pi (above). Report to the user which login works before building on it.
2. Log the Control Center remote's keys and confirm ⓘ. Then build the quick menu with the favourites, because it fixes the colour key problem on its own.
3. Design previews of the browser (rows, focus, login card), 2–4 variants, and wait for the user's pick.
4. `src/youtube.js` and the API, then the browser screen with ASS layout and thumbnails. Measure on the Pi.
5. Search from the web app; HomeKit input; README key table; DESIGN.md §2/§3; this file's status.
6. Test on the TV with both remotes. Check `scripts/check-osd.js` on the Pi (app stopped) after the layout change.

## Open questions for the user

- Which rows, and in which order? (Draft: Für dich, Abos, Weiterschauen.)
- Should Shorts be hidden in the feeds? They would play as normal videos.
- Should the quick menu (ⓘ) also hold Radio, Spiele and Reels, or only the four favourites and YouTube?
