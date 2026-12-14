import path from 'node:path';
import express from 'express';
import { ROOT } from './config.js';
import { extractUrl } from './sources.js';
import { translator } from './shared/i18n.js';
import { iconPng, iconSvg } from './icons.js';

const ICON_SIZES = [180, 192, 512];

/** Web app + JSON API. Live state goes out over SSE at /api/events. */
export default function createWebServer({
  playback, controls, settings, recent, events, remoteKey, instagram, youtube, ytBrowser, party, radio, lights, homekit, presence, lightsView, everythingOff, findPlace, getStatus, getTheme, log,
}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use(express.static(path.join(ROOT, 'public')));
  app.use('/shared', express.static(path.join(ROOT, 'src', 'shared')));

  const action = (fn) => async (req, res) => {
    try {
      const result = await fn(req.body ?? {}, req);
      res.json(result ?? { ok: true });
    } catch (e) {
      log.warn(`${req.method} ${req.path} failed:`, e.message);
      res.status(e.status ?? 500).json({ ok: false, error: e.message, ...(e.why && { why: e.why }) });
    }
  };

  const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

  app.get('/api/status', (req, res) => res.json(getStatus()));
  app.get('/api/events', events.handler());
  app.get('/api/recent', (req, res) => res.json(recent.list()));
  app.get('/api/settings', (req, res) => res.json(settings.get()));
  app.put('/api/settings', action((body) => settings.update(body)));

  // Used by the web app, the iOS "Send to Pi-Cast" Shortcut and Lumen's cast button. `start` (seconds) is where
  // Lumen was in the video; live streams ignore it.
  app.post('/api/play', action(async ({ url, text, start }) => {
    const target = extractUrl(url ?? text);
    if (!target) throw badRequest('No link found');
    if (start !== undefined && !(Number.isFinite(start) && start >= 0)) throw badRequest('start must be seconds (0 or more)');
    await playback.play(target, { owner: 'web', start: start ?? 0 });
  }));

  // GET variant, for Shortcuts that open a URL instead of posting JSON.
  app.get('/share', async (req, res) => {
    const target = extractUrl([req.query.url, req.query.text].join(' '));
    if (!target) return res.redirect('/?error=' + encodeURIComponent('No link found'));
    try {
      await playback.play(target, { owner: 'web' });
      res.redirect('/');
    } catch (e) {
      res.redirect('/?error=' + encodeURIComponent(e.why ? translator(settings.get().language)(e.why) : e.message));
    }
  });

  app.post('/api/pause', action(() => controls.pause()));
  app.post('/api/resume', action(() => controls.resume()));
  app.post('/api/toggle', action(() => controls.toggle()));
  app.post('/api/stop', action(() => controls.stop()));

  app.post('/api/seek', action(({ position, offset }) => {
    if (typeof offset === 'number') return controls.seekBy(offset);
    if (!Number.isFinite(position)) throw badRequest('position or offset required');
    return controls.seek(position);
  }));

  app.post('/api/volume', action((body) => controls.setVolume(body)));

  // Same keys as the TV remote; handy for testing without HDMI-CEC.
  app.post('/api/tv/key', action(({ key }) => ({ ok: true, handled: remoteKey(String(key)) })));

  // Game night. Phones send their player token (from join) in X-Player; the
  // party's state arrives over SSE ('party'), each phone with its own view.
  // Never null: that's the TV remote, which may do what the host does.
  const player = (req) => req.get('X-Player') || '';
  app.post('/api/party/join', action(({ name, color }, req) => party.join(player(req), { name, color })));
  app.post('/api/party/leave', action((body, req) => party.leave(player(req))));
  app.post('/api/party/close', action((body, req) => party.closeBy(player(req))));
  app.post('/api/party/bot', action(({ id, level }, req) => (id ? party.setBot(player(req), id, level ?? null) : party.addBot(player(req), level))));
  app.post('/api/party/select', action(({ game }, req) => party.select(player(req), game)));
  app.post('/api/party/start', action((body, req) => party.start(player(req))));
  app.post('/api/party/end', action((body, req) => party.endGame(player(req))));
  app.post('/api/party/move', action(({ action: move }, req) => party.move(player(req), move)));
  app.post('/api/party/point', action(({ value }, req) => party.point(player(req), value)));

  // Instagram login. The outcome arrives over SSE ('instagram'), since a login
  // can wait minutes for the security code.
  app.get('/api/instagram', (req, res) => res.json(instagram.state));
  app.post('/api/instagram/login', action(({ username, password, sessionid }) => {
    const filled = (v) => typeof v === 'string' && v.trim().length > 0;
    if (filled(sessionid)) return instagram.login({ sessionid });
    if (!filled(username) || !filled(password)) throw badRequest('username and password required');
    return instagram.login({ username, password });
  }));
  app.post('/api/instagram/code', action(({ code }) => instagram.code(typeof code === 'string' ? code : null)));
  app.post('/api/instagram/logout', action(() => instagram.logout()));

  // YouTube with the user's Google account (the browser on the TV). The login
  // is a device code entered at google.com/device; the state also arrives over SSE ('youtube').
  app.get('/api/youtube', (req, res) => res.json(youtube.state));
  app.post('/api/youtube/login', action(() => youtube.login()));
  app.post('/api/youtube/logout', action(() => youtube.logout()));
  // Opens the browser on the TV with the results first. Also for an iOS Shortcut (dictation).
  app.post('/api/youtube/search', action(({ q }) => {
    const query = typeof q === 'string' ? q.trim().slice(0, 100) : '';
    if (!query) throw badRequest('q required');
    if (playback.source) return controls.stop().then(() => ytBrowser.find(query));
    return ytBrowser.find(query);
  }));

  // Weather place: looked up by name; an empty name hides the weather.
  app.post('/api/weather/place', action(async ({ query }) => {
    const name = typeof query === 'string' ? query.trim() : '';
    const place = name ? await findPlace(name.slice(0, 100), settings.get().language) : null;
    if (name && !place) return { ok: false, notFound: true };
    await settings.update({ weatherPlace: place });
    return { ok: true, place };
  }));

  // Radio: stations to add, from radio-browser.info; the list itself is a setting.
  app.get('/api/radio/search', action(async (body, req) => {
    const query = String(req.query.q ?? '').trim().slice(0, 80);
    if (!query) throw badRequest('Missing query');
    return { stations: await radio.search(query) };
  }));

  // Smart lights (docs/SMART-HOME.md). Live changes arrive over SSE ('lights').
  // Body for a device or room: { on, brightness, temperature, color, auto, fade }, each optional.
  // A brightness, temperature or colour makes a bulb MANUAL, { auto: true } AUTO again.
  app.get('/api/lights', (req, res) => res.json(lightsView()));
  app.post('/api/lights/device/:id', action((body, req) => lights.setDevice(req.params.id, body)));
  app.put('/api/lights/device/:id', action((body, req) => lights.configure(req.params.id, body)));
  app.post('/api/lights/room/:room', action((body, req) => lights.setRoom(req.params.room, body)));
  app.post('/api/lights/all', action((body) => lights.setRoom('*', body)));
  app.post('/api/lights/reload', action(() => lights.reload()));
  // The wake-up light, from the phone's evening shortcut: { time: '07:30' } or
  // { times: [...] } (the next one counts); { time: null } clears it; { enabled } switches it on or off.
  app.get('/api/wake', (req, res) => res.json({ wake: lights.view().wake, enabled: lights.view().wakeEnabled }));
  app.post('/api/wake', action((body, req) => {
    // What the shortcut sent, as it came: its alarm fields vary with iOS.
    log.info(`wake: ${req.get('content-type') ?? '-'} ${JSON.stringify(body).slice(0, 500)}`);
    return lights.setWake(body);
  }));
  app.post('/api/scene/:id', action((body, req) => lights.scene(req.params.id)));
  // Everything off, as when the last one leaves: every light, playback, the TV (for a Shortcut).
  app.post('/api/off', action(() => everythingOff('everything off (/api/off)')));
  // Who's home (src/presence.js). POST /api/presence { person } is the Shortcut's "I'm home".
  app.get('/api/presence', (req, res) => res.json(presence.view()));
  app.post('/api/presence', action(({ person }) => presence.arrived(person)));
  app.get('/api/presence/devices', action(() => presence.devices()));
  app.post('/api/presence/person', action((body) => presence.add(body)));
  app.delete('/api/presence/person/:id', action((body, req) => presence.remove(req.params.id)));
  // Apple Home (src/homekit.js): pairing state and setup code; reset forgets every pairing.
  app.get('/api/homekit', (req, res) => res.json(homekit?.view() ?? { running: false }));
  app.post('/api/homekit/reset', action(() => {
    if (!homekit) throw Object.assign(new Error('HomeKit is switched off in config.json'), { status: 409 });
    return homekit.reset();
  }));

  // Icons follow the current accent.
  const sendIcon = (size) => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(await iconPng(getTheme(), size));
    } catch (e) {
      log.debug('icon render failed:', e.message);
      res.status(404).end();
    }
  };
  app.get('/apple-touch-icon.png', sendIcon(180));
  for (const size of ICON_SIZES) app.get(`/icons/${size}.png`, sendIcon(size));
  app.get('/icon.svg', (req, res) => {
    res.set('Cache-Control', 'no-cache').type('image/svg+xml').send(iconSvg(getTheme(), 64));
  });

  app.get('/manifest.webmanifest', (req, res) => {
    const theme = getTheme();
    res.type('application/manifest+json').send({
      name: settings.get().deviceName,
      short_name: 'pi-cast',
      start_url: '/',
      display: 'standalone',
      background_color: theme.phone,
      theme_color: theme.phone,
      icons: ICON_SIZES.map((s) => ({ src: `/icons/${s}.png`, sizes: `${s}x${s}`, type: 'image/png' })),
    });
  });

  return app;
}
