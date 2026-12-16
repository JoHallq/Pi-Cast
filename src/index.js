import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, DATA_DIR } from './config.js';
import { createLogger } from './log.js';
import Mpv from './mpv.js';
import Streamlink from './streamlink.js';
import Ytdl from './ytdl.js';
import Instagram from './instagram.js';
import Reels from './reels.js';
import Party from './games/party.js';
import Weather, { findPlace } from './weather.js';
import AirPlay from './airplay.js';
import TwitchLive from './twitchLive.js';
import YoutubeLive from './youtubeLive.js';
import YtComments from './ytComments.js';
import Radio from './radio.js';
import YouTube from './youtube.js';
import YtBrowser from './ytBrowser.js';
import QuickMenu from './quickMenu.js';
import Lights from './lights.js';
import HomeKit from './homekit.js';
import Presence from './presence.js';
import Playback from './playback.js';
import Cast from './cast.js';
import Settings, { streamlinkQuality } from './settings.js';
import Recent from './recent.js';
import Events from './events.js';
import createControls from './controls.js';
import createWebServer from './web.js';
import ReceiverStore from './receiverStore.js';
import Tv from './tv/tv.js';
import Cec from './cec.js';
import BootSplash from './boot.js';
import Sounds from './sounds.js';
import { KEY_COLORS, themeFor } from './shared/theme.js';
import { translator } from './shared/i18n.js';

const config = loadConfig();
const log = createLogger(config.logLevel);

const settings = new Settings(path.join(DATA_DIR, 'settings.json'), { deviceName: config.deviceName });
const recent = new Recent(path.join(DATA_DIR, 'recent.json'));
const events = new Events();
const getTheme = () => themeFor(settings.get());

const mpv = new Mpv(config, log);
mpv.scriptFilter = (file) => !file.startsWith('sponsorblock') || settings.get().sponsorBlock;
const streamlink = new Streamlink(config, log);
const ytdl = new Ytdl(config, log);
const instagram = new Instagram(log);
const playback = new Playback(mpv, streamlink, ytdl, log, {
  getTwitchQuality: () => streamlinkQuality(settings.get().twitchQuality),
});
const cast = new Cast({
  playback, mpv, log,
  dataStore: new ReceiverStore(path.join(DATA_DIR, 'receiver.json')),
  dialPort: config.dialPort,
  logLevel: config.logLevel,
});
const controls = createControls({ playback, cast, mpv });
const reels = new Reels({
  instagram, playback, controls, log,
});
const party = new Party({ log });
// Who's home (docs/SMART-HOME.md §3): the phones on the Fritzbox's Wi-Fi.
const presence = new Presence({ config, log });
const lights = new Lights({
  config, log, getPlace: () => settings.get().weatherPlace, isHome: () => presence.someoneHome(),
});
// pi-cast as a TV in Apple Home: the adapter is filled in below, once the TV screens and CEC exist.
const homeTv = new EventEmitter();
// Apple Home (docs/SMART-HOME.md §8.3): `"homekit": false` in config.json switches it off.
const homekit = config.homekit === false ? null : new HomeKit({ lights, log, tv: homeTv });
const lightsView = () => ({
  ...lights.view(), homekit: homekit?.view() ?? { running: false }, presence: presence.view(),
});

function lanAddress() {
  const all = Object.values(os.networkInterfaces()).flat()
    .filter((x) => x?.family === 'IPv4' && !x.internal);
  // Skip link-local (169.254.x.x) addresses unless there's nothing else.
  const a = all.find((x) => !x.address.startsWith('169.254.')) ?? all[0];
  return a ? a.address : os.hostname();
}

function getStatus() {
  return {
    ...playback.status(),
    deviceName: settings.get().deviceName,
    pairingCode: cast.pairingCode,
    senders: cast.senders(),
  };
}

// --- Live updates to the web app (debounced: mpv can change several properties at once) ---
let statusTimer = null;
function pushStatus() {
  statusTimer ??= setTimeout(() => {
    statusTimer = null;
    events.send('status', getStatus());
  }, 150);
}
events.setSnapshot((player) => ({
  status: getStatus(), settings: settings.get(), recent: recent.list(), instagram: instagram.state, youtube: youtube.state, party: party.viewFor(player),
  lights: lightsView(),
}));
// A fade or a scene changes several lights at once.
let lightsTimer = null;
lights.on('change', () => {
  lightsTimer ??= setTimeout(() => {
    lightsTimer = null;
    events.send('lights', lightsView());
  }, 100);
});
homekit?.on('change', () => events.send('lights', lightsView()));
presence.on('change', () => events.send('lights', lightsView()));
// Each phone gets its own view of the game night (who they are).
let partyTimer = null;
party.on('change', () => {
  partyTimer ??= setTimeout(() => {
    partyTimer = null;
    events.sendEach('party', (player) => party.viewFor(player));
  }, 30);
});
instagram.on('change', (state) => events.send('instagram', state));
// The polled time-pos only matters while something plays (the backdrop ticks too).
mpv.on('property', (name) => {
  if (name !== 'time-pos' || playback.source) pushStatus();
});
playback.on('change', pushStatus);
cast.on('change', pushStatus);

playback.on('loaded', () => {
  const s = playback.source;
  if (s.kind === 'instagram') return; // every Reel would push the rest out
  const { url, kind, thumbnail, channel } = s;
  recent.add({ url, kind, title: s.title ?? mpv.props['media-title'] ?? url, channel, thumbnail })
    .then(() => events.send('recent', recent.list()))
    .catch((e) => log.warn('saving recent list failed:', e.message));
});

// --- Applying settings ---
// mpv can't unload scripts, so SponsorBlock on/off needs an mpv restart; that
// waits until nothing is playing.
let mpvRestartPending = false;
function restartMpvWhenIdle() {
  if (!playback.source) {
    mpvRestartPending = false;
    mpv.restart();
  } else {
    mpvRestartPending = true;
  }
}
playback.on('change', () => {
  if (mpvRestartPending) restartMpvWhenIdle();
});
// The Pi 3 can't fit the overlays and then draws none of them until mpv
// restarts (DESIGN §4.2). Log what was on screen, and restart once idle.
mpv.on('log', (text) => {
  if (!text.includes('OSD bitmaps do not fit') || mpvRestartPending) return;
  log.warn(`overlays didn't fit (screen ${tv.screen()}: ${tv.layerSummary()}); restarting mpv when idle`);
  saveOsdSnapshot();
  restartMpvWhenIdle();
});

// The journal lives in RAM on Raspberry Pi OS and is gone after a reboot, so
// the overflow also goes to a file: `node scripts/check-osd.js <file>` replays it.
const OSD_DIR = path.join(DATA_DIR, 'osd-overflow');
const OSD_KEEP = 10;
function saveOsdSnapshot() {
  try {
    const { kind, url, title } = playback.source || {};
    const snapshot = { at: new Date().toISOString(), playing: kind ? { kind, url, title } : null, ...tv.osdSnapshot() };
    fs.mkdirSync(OSD_DIR, { recursive: true });
    const file = path.join(OSD_DIR, `${snapshot.at.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(snapshot, null, 1));
    log.warn('overflow snapshot saved to', file);
    for (const old of fs.readdirSync(OSD_DIR).sort().slice(0, -OSD_KEEP)) fs.rmSync(path.join(OSD_DIR, old));
  } catch (e) {
    log.error('overflow snapshot failed:', e.message);
  }
}

settings.on('change', (values, changed) => {
  log.info('settings changed:', changed.join(', '));
  events.send('settings', values);
  if (changed.includes('deviceName')) {
    cast.restart(values.deviceName).catch((e) => log.error('cast receiver restart failed:', e.message));
  }
  if (changed.includes('sponsorBlock')) restartMpvWhenIdle();
  pushStatus();
});

// --- TV screens ---
const airplay = new AirPlay(log);
airplay.start();
const sounds = new Sounds({
  config, mpv, playback, airplay, settings, log,
});
sounds.start();
// A video takes the audio device from AirPlay (the session ends on the phone);
// AirPlay starting stops whatever plays, since picking pi-cast means music.
const releaseSounds = mpv.beforeLoad;
mpv.beforeLoad = async () => {
  await airplay.release();
  await releaseSounds?.();
};
airplay.on('session', (on) => {
  if (on && playback.source) controls.stop().catch((e) => log.warn('stopping for AirPlay failed:', e.message));
});
const weather = new Weather({ settings, log });
weather.start();
const twitchLive = new TwitchLive({ settings, playback, log });
twitchLive.start();
const youtubeLive = new YoutubeLive({ settings, playback, log });
youtubeLive.start();
const ytComments = new YtComments({ playback, settings, sounds, log });
// A paused video shows its own screen; the comment card would sit on it.
mpv.on('property', (name, value) => {
  if (name === 'pause' && value) ytComments.close();
});
const radio = new Radio({ settings, playback, sounds, log });
// The YouTube browser with the user's Google login (docs/YOUTUBE-BROWSER.md).
const youtube = new YouTube({ settings, log });
const ytBrowser = new YtBrowser({
  youtube, playback, sounds, log,
});
// ⓘ on the Apple TV remote: the favourites and the places (the remote has no colour keys).
const quickMenu = new QuickMenu({ settings, sounds, run: (id) => quickRun(id) });
youtube.on('change', (state) => events.send('youtube', state));
/**
 * The settings panel's power row. A Pi 3 only starts again when its power is
 * reconnected. The toast shows for a moment first; systemd then stops Pi-Cast
 * as usual. Allowed through a sudoers rule for exactly this (install.sh).
 */
function powerOff() {
  log.info('powering off (settings panel)');
  setTimeout(() => {
    execFile('sudo', ['-n', 'systemctl', 'poweroff'], (e) => {
      if (e) log.warn('powering off failed:', e.message);
    });
  }, 1500);
}
const tv = new Tv({
  mpv, playback, cast, settings, sounds, reels, weather, instagram, airplay, twitchLive, youtubeLive, party, log,
  ytComments, radio, youtube, ytBrowser, quickMenu, remote: `${os.hostname()}.local:${config.webPort}`, powerOff,
});
tv.start();
reels.on('toast', (key, sound) => tv.toast(translator(settings.get().language)(key), { sound }));
party.on('toast', (key) => tv.toast(translator(settings.get().language)(key)));
party.on('sound', (name) => sounds.play(name));
ytComments.on('empty', () => tv.toast(translator(settings.get().language)('commentsNone'), { sound: 'error' }));

// Keeps the Plymouth boot splash in the current accent.
new BootSplash({ settings, log });

// --- TV remote (HDMI-CEC) ---
const cec = new Cec({ name: settings.get().deviceName, log });
const REMOTE_ACTIONS = {
  ok: () => controls.toggle(),
  playpause: () => controls.toggle(),
  play: () => controls.resume(),
  pause: () => controls.pause(),
  stop: () => controls.stop(),
  back: () => controls.stop(),
  left: () => controls.seekBy(-10),
  rewind: () => controls.seekBy(-10),
  right: () => controls.seekBy(10),
  fastforward: () => controls.seekBy(10),
  backward: () => controls.seekBy(-30),
  forward: () => controls.seekBy(30),
};
const SEEK_KEYS = new Set(['left', 'right', 'rewind', 'fastforward', 'backward', 'forward']);
/** A colour key plays its favourite, on any screen, like "Play a link" in the web app. */
function playShortcut(color) {
  const tr = translator(settings.get().language);
  const shortcut = settings.get().shortcuts[color];
  const keyName = tr(`key${color[0].toUpperCase()}${color.slice(1)}`);
  if (!shortcut) {
    tv.toast(tr('shortcutUnset', { key: keyName }), { dot: KEY_COLORS[color], sound: 'error' });
    return;
  }
  tv.toast(shortcut.name, { dot: KEY_COLORS[color] });
  playback.play(shortcut.url, { owner: 'web' }).catch((e) => {
    log.warn(`${color} key: ${e.message}`);
    if (!e.why) tv.toast(tr('couldntPlay'), { sound: 'error' }); // with `why`, 'ended' showed it
  });
}

/** A key from the TV remote (or /api/tv/key); returns true if it did something. */
function remoteKey(key) {
  if (key in KEY_COLORS) {
    quickMenu.close();
    playShortcut(key);
    return true;
  }
  // The quick menu (ⓘ) takes every key while it's open.
  if (quickMenu.key(key)) return true;
  // Reels, game night, the radio grid, the YouTube browser, then the settings panel (and OK on the home screen) come first.
  if (reels.key(key) || (tv.screen() === 'games' && party.key(key)) || radio.key(key) || ytBrowser.key(key) || tv.key(key)) return true;
  if (tv.screen() === 'airplay' && (key === 'back' || key === 'stop')) {
    airplay.release();
    return true;
  }
  if (key === 'up' && tv.screen() === 'home') {
    reels.open().catch((e) => log.warn('opening Reels failed:', e.message));
    return true;
  }
  if (key === 'down' && tv.screen() === 'home') {
    party.open();
    return true;
  }
  if (key === 'left' && tv.screen() === 'home') {
    radio.open();
    return true;
  }
  if (key === 'right' && tv.screen() === 'home') {
    ytBrowser.open();
    return true;
  }
  const screen = tv.screen();
  // A station: ◀ ▶ switch stations, ▲ ▼ the volume; OK and Back as for videos.
  if (screen === 'radio') {
    if (key === 'left' || key === 'right') {
      radio.step(key === 'left' ? -1 : 1);
      return true;
    }
    if (key === 'up' || key === 'down') {
      const level = Math.max(0, Math.min(100, Math.round((mpv.props.volume ?? 100) / 5) * 5 + (key === 'up' ? 5 : -5)));
      controls.setVolume({ level }).catch((e) => log.debug('volume failed:', e.message));
      tv.toast(translator(settings.get().language)('volumeToast', { level }));
      return true;
    }
  }
  // ▼ over a YouTube video: its comments, one at a time.
  if ((screen === 'playing' || ytComments.open) && ytComments.key(key)) return true;
  // ▲ over a running video: the timeline; seeking shows it too.
  if (key === 'up' && tv.screen() === 'playing') {
    tv.showTimeline();
    return true;
  }
  if (!playback.source || !REMOTE_ACTIONS[key]) return false;
  Promise.resolve(REMOTE_ACTIONS[key]()).catch((e) => log.debug(`remote key ${key} failed:`, e.message));
  if (SEEK_KEYS.has(key) && tv.screen() === 'playing') tv.showTimeline();
  return true;
}
cec.on('key', remoteKey);
playback.on('play', () => {
  if (settings.get().cecEnabled && settings.get().cecSwitchInput) cec.switchInput();
});
// TV off: stop, and the home screen holds still. TV on: it moves again, with the startup sound,
// and the widgets (weather, LIVE tags) are fetched again.
function setStandby(on) {
  if (on === playback.standby) return;
  log.info(on ? 'TV is off: standby' : 'TV is on: waking up');
  playback.setStandby(on); // first, so stopping brings the backdrop back paused
  if (on) playback.stop().catch((e) => log.warn('stopping for standby failed:', e.message));
  else {
    weather.refresh();
    twitchLive.refresh();
    youtubeLive.refresh();
  }
  // Not when the TV was woken by a cast: the video is already on its way.
  if (!on && !playback.source) sounds.startup();
}
cec.on('power', (power) => setStandby(power === 'standby' && settings.get().cecStandby));

// --- Nobody home: everything off. First one back: the lights' arrival rules. ---
/** Every light off, playback stopped, the TV to standby: the last one leaving, or POST /api/off. */
function everythingOff(why) {
  const result = lights.allOff(why);
  if (playback.source) controls.stop().catch((e) => log.warn(`stopping (${why}) failed:`, e.message));
  if (settings.get().cecEnabled) cec.standby();
  return { ok: true, lights: result.devices ?? 0 };
}
presence.on('leave', ({ last }) => {
  if (last) everythingOff('nobody home');
});
presence.on('arrive', ({ first }) => {
  if (first) lights.arrived();
});

// --- pi-cast as a TV in Apple Home (src/homekit.js) ---
const HOME_INPUTS = {
  home: 1, radio: 2, games: 3, reels: 4, youtube: 5,
};
/** Back to the home screen: closes Reels, game night, the radio grid and the YouTube browser, and stops what plays. */
function goHome() {
  quickMenu.close();
  if (reels.active) reels.close();
  if (party.active) party.close();
  if (radio.active) radio.close();
  if (ytBrowser.active) ytBrowser.close();
  if (playback.source) controls.stop().catch((e) => log.warn('stopping failed:', e.message));
}
/** A place from the quick menu or Apple Home's inputs, from wherever the TV is. */
function openPlace(id) {
  goHome();
  if (id === 'radio') radio.open();
  if (id === 'games') party.open();
  if (id === 'youtube') ytBrowser.open();
  if (id === 'reels') reels.open().catch((e) => log.warn('opening Reels failed:', e.message));
}
/** The quick menu's tiles: a favourite plays, a place opens. */
function quickRun(id) {
  if (id in KEY_COLORS) playShortcut(id);
  else openPlace(id);
}
Object.assign(homeTv, {
  name: 'Fernseher',
  inputs: [
    { id: HOME_INPUTS.home, name: 'Startseite', home: true },
    { id: HOME_INPUTS.radio, name: 'Radio' },
    { id: HOME_INPUTS.games, name: 'Spieleabend' },
    { id: HOME_INPUTS.reels, name: 'Instagram Reels' },
    { id: HOME_INPUTS.youtube, name: 'YouTube' },
  ],
  // The TV's own power over CEC; without CEC, whether pi-cast is in standby.
  power: () => (settings.get().cecEnabled && cec.power ? cec.power === 'on' : !playback.standby),
  setPower(on) {
    if (!settings.get().cecEnabled) return setStandby(!on);
    if (on) cec.switchInput();
    else cec.standby();
  },
  input() {
    const screen = tv.screen();
    if (screen === 'radio' || screen === 'radioList') return HOME_INPUTS.radio;
    if (screen === 'games') return HOME_INPUTS.games;
    if (screen === 'reels') return HOME_INPUTS.reels;
    if (screen === 'youtube') return HOME_INPUTS.youtube;
    return HOME_INPUTS.home;
  },
  setInput(id) {
    if (settings.get().cecEnabled) cec.switchInput(); // picking an input means watching
    if (id === homeTv.input()) return;
    const place = Object.keys(HOME_INPUTS).find((k) => HOME_INPUTS[k] === id);
    if (place === 'home') goHome();
    else if (place) openPlace(place);
  },
  key: (key) => remoteKey(key),
  volume(step) {
    const level = Math.max(0, Math.min(100, Math.round((mpv.props.volume ?? 100) / 5) * 5 + step * 5));
    controls.setVolume({ level }).catch((e) => log.debug('volume failed:', e.message));
    tv.toast(translator(settings.get().language)('volumeToast', { level }));
  },
  muted: () => !!mpv.props.mute,
  setMuted: (on) => controls.setVolume({ muted: on }).catch((e) => log.debug('mute failed:', e.message)),
});
let homeTvTimer = null;
const homeTvChanged = () => {
  homeTvTimer ??= setTimeout(() => {
    homeTvTimer = null;
    homeTv.emit('change');
  }, 200);
};
for (const source of [playback, radio, party, reels, ytBrowser]) source.on('change', homeTvChanged);
cec.on('power', homeTvChanged);
mpv.on('property', (name) => {
  if (name === 'mute') homeTvChanged();
});
settings.on('change', (values, changed) => {
  if (changed.includes('cecStandby') && !values.cecStandby) setStandby(false);
  if (changed.includes('cecEnabled')) (values.cecEnabled ? cec.start() : cec.stop());
  else if (changed.includes('deviceName')) cec.restart(values.deviceName);
});
if (settings.get().cecEnabled) cec.start();

// --- Start ---
/**
 * The boot splash stays up until mpv is about to take the screen (with no
 * gap, as the TV would show black). picast.service is Type=notify and ordered
 * before plymouth-quit, so telling systemd we're ready lets Plymouth go; mpv
 * then starts once the display is free.
 */
async function endSplash() {
  if (!process.env.NOTIFY_SOCKET) return; // not under systemd, or not at boot
  await new Promise((resolve) => {
    execFile('systemd-notify', ['--ready'], (e) => {
      if (e) log.warn('telling systemd we are ready failed:', e.message);
      resolve();
    });
  });
  for (let i = 0; i < 100 && fs.existsSync('/run/plymouth/pid'); i++) await new Promise((r) => setTimeout(r, 100));
}
await endSplash();
// Splash, then the startup sound, then the home screen.
const startedAt = performance.now(); // the wall clock jumps when NTP syncs during boot
playback.once('backdrop', () => {
  log.info(`home screen up ${((performance.now() - startedAt) / 1000).toFixed(1)} s after the splash`);
  sounds.booted();
});
// Doesn't wait for mpv: it retries in the background if it can't start.
mpv.start();
// The Python workers start once the home screen is up (or after 30 s), so
// they don't slow mpv's start on the Pi 3 while the screen is black.
let workersStarted = false;
function startWorkers() {
  if (workersStarted) return;
  workersStarted = true;
  ytdl.start();
  instagram.start();
  streamlink.start();
  lights.start();
  presence.start();
  homekit?.start();
  youtube.start();
}
playback.once('backdrop', startWorkers);
setTimeout(startWorkers, 30000).unref();
const web = createWebServer({
  playback, controls, settings, recent, events, remoteKey, instagram, youtube, ytBrowser, party, radio, lights, homekit, presence, lightsView, everythingOff, findPlace, getStatus, getTheme, log,
});
web.listen(config.webPort, () => {
  log.info(`Pi-Cast "${settings.get().deviceName}" ready — web app at http://${lanAddress()}:${config.webPort}`);
});
// Not awaited, and never throws: when YouTube breaks casting, the rest keeps running.
cast.start(settings.get().deviceName);

// One feature's forgotten promise must not take the web app, HomeKit and the
// lights down with it. (Synchronous uncaught exceptions still end the process;
// systemd restarts it.)
process.on('unhandledRejection', (e) => log.error('unhandled rejection:', e?.stack ?? e));

async function shutdown() {
  log.info('shutting down');
  cec.stop();
  ytdl.stop();
  instagram.stop();
  lights.stop();
  presence.stop();
  await homekit?.stop().catch(() => {});
  await streamlink.close();
  streamlink.stop();
  await cast.stop();
  await mpv.shutdown();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
