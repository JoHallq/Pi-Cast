import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ACCENTS, KEY_COLORS, TWITCH_QUALITIES, isHex } from './shared/theme.js';
import { LANGUAGES } from './shared/i18n.js';

const bool = (v) => typeof v === 'boolean';
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** { red, green, yellow, blue }: each null or { name, url } with an http(s) link. */
const shortcutsOk = (v) => isObject(v) && Object.entries(v).every(([color, s]) => color in KEY_COLORS && (s === null || (
  isObject(s) && typeof s.name === 'string' && s.name.trim().length > 0 && s.name.length <= 30
  && typeof s.url === 'string' && /^https?:\/\/\S+$/i.test(s.url) && s.url.length <= 500)));

/** Up to 24 radio stations: { name, url, tags } (tags: a short genre line, may be empty). */
const stationsOk = (v) => Array.isArray(v) && v.length <= 24 && v.every((s) => isObject(s)
  && typeof s.name === 'string' && s.name.trim().length > 0 && s.name.length <= 40
  && typeof s.url === 'string' && /^https?:\/\/\S+$/i.test(s.url) && s.url.length <= 500
  && (s.tags === undefined || (typeof s.tags === 'string' && s.tags.length <= 60)));

/** null, or { name, lat, lon } from the geocoder (see weather.js). */
const placeOk = (v) => v === null || (isObject(v) && typeof v.name === 'string' && v.name.length <= 80
  && Number.isFinite(v.lat) && Math.abs(v.lat) <= 90 && Number.isFinite(v.lon) && Math.abs(v.lon) <= 180);

// Each setting: default value and a validator for incoming values.
const SCHEMA = {
  accent: { def: 'violet', ok: (v) => v === 'custom' || v in ACCENTS },
  customAccent: { def: '#A898FF', ok: isHex },
  // Drifting glows on the boot splash and the home backdrop.
  bootAnimation: { def: true, ok: bool },
  // UI sounds and the startup sound.
  sounds: { def: true, ok: bool },
  sponsorBlock: { def: true, ok: bool },
  clock24: { def: true, ok: bool },
  language: { def: 'en', ok: (v) => v in LANGUAGES },
  // Favourites on the remote's colour keys.
  shortcuts: {
    def: {
      red: { name: 'Trymacs', url: 'https://www.twitch.tv/trymacs' },
      green: { name: 'BigSpin', url: 'https://www.twitch.tv/bigspincr' },
      yellow: null,
      blue: null,
    },
    ok: shortcutsOk,
  },
  // The radio grid on ◀ from the home screen.
  radioStations: {
    def: [
      { name: '1LIVE', url: 'https://wdr-1live-live.icecastssl.wdr.de/wdr/1live/live/mp3/128/stream.mp3', tags: 'pop, rock' },
      { name: 'SWR3', url: 'https://liveradio.swr.de/sw282p3/swr3/play.mp3', tags: 'pop, rock' },
      { name: 'FM4', url: 'https://orf-live.ors-shoutcast.at/fm4-q2a', tags: 'alternative, electronic' },
      { name: 'Deutschlandfunk', url: 'https://st01.sslstream.dlf.de/dlf/01/128/mp3/stream.mp3', tags: 'news, culture' },
      { name: 'bigFM', url: 'https://stream.bigfm.de/deutschland/mp3-128/radio-browser', tags: 'charts, hip-hop' },
      { name: 'Radio BOB!', url: 'https://streams.radiobob.de/bob-national/mp3-192/mediaplayer', tags: 'rock' },
      { name: 'Klassik Radio', url: 'https://live.streams.klassikradio.de/klassikradio-deutschland/stream/mp3', tags: 'classical' },
      { name: 'Lofi Radio', url: 'https://0nlineradio.radioho.st/0r-lo-fi', tags: 'lofi, chill' },
    ],
    ok: stationsOk,
  },
  // Where the home screen's weather is for; null hides it.
  weatherPlace: { def: null, ok: placeOk },
  // A quiet tone instead of silence while the home screen shows, so a sound system on the TV's
  // headphone jack that sleeps after 15 min without music (Kenwood M-918DAB) stays on:
  // null (off) or { hz: 10-20000, db: -90 to -10 (dBFS) }. See src/sounds.js.
  keepAlive: {
    def: null,
    ok: (v) => v === null || (isObject(v) && Number.isFinite(v.hz) && v.hz >= 10 && v.hz <= 20000
      && Number.isFinite(v.db) && v.db >= -90 && v.db <= -10),
  },
  deviceName: { def: 'pi-cast', ok: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 40 },
  twitchQuality: { def: '720p60', ok: (v) => TWITCH_QUALITIES.includes(v) },
  cecEnabled: { def: true, ok: bool },
  cecSwitchInput: { def: true, ok: bool },
  // Stop and go dark while the TV is off; startup sound when it's back.
  cecStandby: { def: true, ok: bool },
};

/**
 * User settings, changed from the web app or the TV settings panel and
 * persisted in data/settings.json. Emits 'change' (settings, changedKeys).
 */
export default class Settings extends EventEmitter {
  constructor(file, { deviceName } = {}) {
    super();
    this.file = file;
    this.values = Object.fromEntries(Object.entries(SCHEMA).map(([k, s]) => [k, s.def]));
    if (deviceName) this.values.deviceName = deviceName;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(saved)) {
        if (SCHEMA[k]?.ok(v)) this.values[k] = v;
      }
    } catch { /* first run */ }
  }

  get() {
    return { ...this.values };
  }

  /** Applies a partial update. Throws (status 400) on unknown keys or bad values. */
  async update(patch) {
    const changed = [];
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (!SCHEMA[k]) throw Object.assign(new Error(`Unknown setting: ${k}`), { status: 400 });
      const value = typeof v === 'string' ? v.trim() : v;
      if (!SCHEMA[k].ok(value)) throw Object.assign(new Error(`Invalid value for ${k}`), { status: 400 });
      if (this.values[k] !== value) changed.push(k);
    }
    if (!changed.length) return this.get();
    for (const k of changed) this.values[k] = typeof patch[k] === 'string' ? patch[k].trim() : patch[k];
    await this.#save();
    this.emit('change', this.get(), changed);
    return this.get();
  }

  async #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.values, null, 2));
    await fs.promises.rename(tmp, this.file);
  }
}

/** streamlink quality list for a setting: the choice first, then lower fallbacks. */
export function streamlinkQuality(choice) {
  const i = TWITCH_QUALITIES.indexOf(choice);
  // Twitch names its 30 fps streams "480p30"; a bare "480p" matches none of them.
  const names = TWITCH_QUALITIES.slice(i < 0 ? 1 : i).flatMap((q) => (/p\d+$/.test(q) ? [q] : [q, `${q}30`]));
  return [...names, 'best'].join(',');
}
