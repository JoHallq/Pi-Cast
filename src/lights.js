import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT, DATA_DIR } from './config.js';
import { sunTimes, isDark } from './sun.js';

const WORKER = path.join(ROOT, 'bin', 'lights.py');
// Written by tinytuya's wizard (docs/SMART-HOME.md §2.1): ids, keys, IPs, datapoints.
const TUYA_FILE = path.join(DATA_DIR, 'tuya', 'devices.json');
// Ours: names, rooms, scenes.
const CONFIG_FILE = path.join(DATA_DIR, 'lights.json');

const DEFAULT_ROOMS = [
  { id: 'wohnzimmer', name: 'Wohnzimmer' },
  { id: 'kueche', name: 'Küche' },
  { id: 'zimmer', name: 'Mein Zimmer' },
  { id: 'flur', name: 'Flur' },
];
// `set`: room id (or "*" for every light) -> what to do; `fade` in seconds.
const DEFAULT_SCENES = [
  { id: 'alles-an', name: 'Alles an', fade: 1, set: { '*': { on: true, auto: true } } },
  { id: 'alles-aus', name: 'Alles aus', fade: 2, set: { '*': { on: false } } },
  { id: 'kino', name: 'Kino', fade: 3, set: { wohnzimmer: { on: true, brightness: 8, temperature: 0 }, kueche: { on: false }, flur: { on: false } } },
  { id: 'gute-nacht', name: 'Gute Nacht', fade: 5, set: { '*': { on: false } } },
];

const MAX_FADE = 3600; // the wake-up light fades for half an hour

// AUTO (docs/SMART-HOME.md §4): a bulb in AUTO follows the time of day in colour
// mode (the bulbs' white mode isn't warm enough at night): [hour, hue 0-360,
// saturation %, brightness %], linear in between. `daylight` in data/lights.json
// replaces it. A bulb set by hand (brightness, colour, temperature) is MANUAL
// until it's set to AUTO again.
const DAYLIGHT = [
  [0, 30, 100, 35], [5, 30, 100, 35], [6.5, 32, 85, 50], [8, 35, 50, 85], [10, 38, 20, 100],
  [16, 38, 20, 100], [18, 35, 45, 90], [20, 32, 70, 70], [22, 31, 90, 50], [23, 30, 100, 40], [24, 30, 100, 35],
];
// Following the sun: from half an hour before sunset to half an hour after it
// (and the same around sunrise, backwards) AUTO turns at least this warm, so a
// winter evening at 16:30 isn't lit like noon. The clock curve wins where it's
// warmer still (late evening, night).
const DUSK = { h: 32, s: 75, brightness: 75 };
const DUSK_RAMP = 30 * 60 * 1000;
const AUTO_EVERY = 5 * 60 * 1000;
const AUTO_FADE = 60; // each step, unnoticed
const AUTO_ON_FADE = 1; // a light just switched on elsewhere
const SCHEDULE_EVERY = 60 * 1000;

// The wake-up light (§4) is part of AUTO: for the bulbs in the wake room, the
// AUTO look in the half hour before the alarm rises from the first look to the
// last (brightness on the eye's curve, as the worker's fades), holds that for
// half an hour after it, then AUTO's day curve takes over again.
const WAKE_LEAD = 30 * 60 * 1000;
const WAKE_HOLD = 30 * 60 * 1000;
const WAKE_FROM = { h: 30, s: 100, brightness: 1 };
const WAKE_TO = { h: 38, s: 20, brightness: 100 };
const WAKE_ROOM = 'zimmer';
const WAKE_EVERY = 20 * 1000;
// Coming home after dark (§4): this room's bulbs come on. `arriveRoom` in data/lights.json changes it.
const ARRIVE_ROOM = 'flur';
// Coming home at any time of day: the scheduled lights (fairy lights) come on for
// this long; after it their schedule decides again (still on after dark, else off).
const ARRIVE_ON = 30 * 60 * 1000;
// "onWith" (§4): a light that comes on after dark when another device comes
// online, e.g. the room's ceiling lamp with the desk lamp on the PC's outlet. A
// device offline for less than this was a Wi-Fi drop, not switched on.
const ON_WITH_OFFLINE = 2 * 60 * 1000;

/**
 * The next alarm from what the phone sends: '07:30' or '7:30 AM' (the next time
 * it's that time), '14.12.2026, 07:30' or an ISO time (that moment). Null if none
 * or past.
 */
export function nextAlarm(value, now = new Date()) {
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const t = new Date(value);
    return Number.isNaN(t.getTime()) || t <= now ? null : t;
  }
  // With a date ('14.12.2026, 07:30', as a German iPhone formats one): that moment;
  // already past, it's no alarm (a shortcut sending the current time by mistake).
  const d = value.match(/(\d{1,2})\.(\d{1,2})\.(\d{4}),?\s*(\d{1,2}):(\d{2})/);
  if (d) {
    const t = new Date(Number(d[3]), Number(d[2]) - 1, Number(d[1]), Number(d[4]), Number(d[5]));
    return Number.isNaN(t.getTime()) || t <= now ? null : t;
  }
  const m = value.match(/(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?/i) ?? value.match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  if (m[3]) hour = (hour % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
  if (hour > 23 || minute > 59) return null;
  const t = new Date(now);
  t.setHours(hour, minute, 0, 0);
  if (t <= now) t.setDate(t.getDate() + 1);
  return t;
}

/** The wake-up look at `now` for an alarm at `at` (ms), or null outside its hour. */
export function wakeLook(now, at) {
  if (now < at - WAKE_LEAD || now >= at + WAKE_HOLD) return null;
  if (now >= at) return { ...WAKE_TO };
  const p = (now - (at - WAKE_LEAD)) / WAKE_LEAD;
  const lerp = (a, b) => a + (b - a) * p;
  const eye = (b) => ((b - 1) / 99) ** (1 / 2.2);
  const brightness = 1 + 99 * lerp(eye(WAKE_FROM.brightness), eye(WAKE_TO.brightness)) ** 2.2;
  return { h: Math.round(lerp(WAKE_FROM.h, WAKE_TO.h)), s: Math.round(lerp(WAKE_FROM.s, WAKE_TO.s)), brightness: Math.round(brightness) };
}

/**
 * The AUTO look at a time: { h: 0-360, s: 0-100, brightness: 1-100 }. With
 * `sun` ({ rise, set } as Dates), at least as warm as DUSK while it's dark.
 */
export function daylightLook(date = new Date(), curve = DAYLIGHT, sun = null) {
  const look = clockLook(date, curve);
  if (!sun) return look;
  const now = date.getTime();
  const ramp = (edge) => clamp((now - edge + DUSK_RAMP) / (2 * DUSK_RAMP), 0, 1);
  const dark = Math.max(ramp(sun.set.getTime()), 1 - ramp(sun.rise.getTime()));
  if (!dark) return look;
  const toward = (a, b) => Math.round(a + (b - a) * dark);
  return {
    h: Math.min(look.h, toward(look.h, DUSK.h)),
    s: Math.max(look.s, toward(look.s, DUSK.s)),
    brightness: Math.max(1, Math.min(look.brightness, toward(look.brightness, DUSK.brightness))),
  };
}

function clockLook(date, curve) {
  const t = date.getHours() + date.getMinutes() / 60;
  const i = Math.max(1, curve.findIndex(([hour]) => hour > t));
  const [t0, ...a] = curve[i - 1];
  const [t1, ...b] = curve[i] ?? curve[i - 1];
  const f = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const [h, s, brightness] = a.map((x, k) => Math.round(x + (b[k] - x) * f));
  return { h, s, brightness: Math.max(1, brightness) };
}

function python() {
  const venv = process.platform === 'win32'
    ? path.join(ROOT, '.venv', 'Scripts', 'python.exe')
    : path.join(ROOT, '.venv', 'bin', 'python');
  if (fs.existsSync(venv)) return venv;
  return process.platform === 'win32' ? 'python' : 'python3';
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${path.basename(file)}: ${e.message}`);
    return fallback;
  }
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/** '#rrggbb' -> { h: 0-360, s: 0-100 } (the brightness is set separately). */
function hexToHs(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => x / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round((h * 60 + 360) % 360), s: max ? Math.round((d / max) * 100) : 0 };
}

/** The datapoints the worker needs, from the wizard's mapping; null for devices we don't drive. */
function describe(dev) {
  const byCode = {};
  for (const [dp, m] of Object.entries(dev.mapping ?? {})) byCode[m.code] = { dp, values: m.values ?? {} };
  const dp = (code) => byCode[code]?.dp;
  if (byCode.switch_led && byCode.bright_value_v2) {
    return {
      kind: 'bulb',
      dps: {
        switch: dp('switch_led'), mode: dp('work_mode'), bright: dp('bright_value_v2'), temp: dp('temp_value_v2'),
        colour: dp('colour_data_v2'), control: dp('control_data'), dnd: dp('do_not_disturb'),
      },
    };
  }
  if (byCode.switch_1) {
    const named = { power: 'cur_power', current: 'cur_current', voltage: 'cur_voltage', energy: 'add_ele' };
    const dps = { switch: dp('switch_1'), scales: {} };
    for (const [name, code] of Object.entries(named)) {
      if (!byCode[code]) continue;
      dps[name] = byCode[code].dp;
      dps.scales[name] = byCode[code].values.scale ?? 0;
    }
    return { kind: 'plug', dps };
  }
  return null;
}

/**
 * The flat's smart lights (docs/SMART-HOME.md): Tuya bulbs and plugs, held by
 * the worker bin/lights.py over the LAN. Here: which device is which (names,
 * rooms), scenes, and turning "Wohnzimmer to 20 %" into commands.
 *
 * Emits 'change' with view() whenever a light changes, from here or elsewhere.
 */
export default class Lights extends EventEmitter {
  /**
   * getPlace: () => { lat, lon } or null, for sunrise and sunset (the weather place).
   * isHome: () => whether someone's home (src/presence.js): nobody home, no schedule
   * switches a light on and the wake-up light doesn't run.
   */
  constructor({ config, log, getPlace = () => null, isHome = () => true }) {
    super();
    this.log = log;
    this.enabled = config.lights !== false;
    this.devices = new Map(); // id -> { id, key, ip, version, kind, dps, tuyaName }
    this.states = new Map(); // id -> { online, state }
    this.config = { devices: {}, rooms: DEFAULT_ROOMS, scenes: DEFAULT_SCENES };
    this.switchedOn = new Map(); // id -> until when its "on" report is our own doing
    this.busy = new Map(); // id -> until when a fade sent to it still runs
    this.autoTimer = null;
    this.getPlace = getPlace;
    this.isHome = isHome;
    this.scheduled = new Map(); // id -> what its schedule last wanted (on or off)
    this.wakeStarted = { at: null, ids: new Set() }; // bulbs whose wake-up fade was sent
    this.welcomeUntil = 0; // until when the scheduled lights stay on after coming home
    this.wasDark = undefined; // for "onWith": whether it was dark at the last check
    this.offlineSince = new Map(); // id -> when it went offline
    this.worker = null;
    this.ready = false;
    this.stopped = false;
    this.restartDelay = 2000;
  }

  /** Reads the device and config files; the worker gets the new list. Returns view(). */
  load() {
    const tuya = readJson(TUYA_FILE, []);
    const config = readJson(CONFIG_FILE, null);
    this.config = {
      devices: config?.devices ?? {},
      rooms: config?.rooms ?? DEFAULT_ROOMS,
      scenes: config?.scenes ?? DEFAULT_SCENES,
      daylight: Array.isArray(config?.daylight) ? config.daylight : undefined, // a curve of our own
      wake: config?.wake ?? undefined, // { at: ISO time, room }
      wakeOff: config?.wakeOff === true ? true : undefined, // the wake-up light switched off: alarms are kept, nothing lights up
      arriveRoom: config?.arriveRoom ?? undefined,
    };
    this.devices.clear();
    for (const dev of Array.isArray(tuya) ? tuya : tuya.devices ?? []) {
      const d = describe(dev);
      if (!d) {
        this.log.debug(`lights: skipping ${dev.name} (${dev.product_name}): not a bulb or plug we know`);
        continue;
      }
      if (!dev.key || !dev.ip) {
        this.log.warn(`lights: ${dev.name} has no ${dev.key ? 'IP' : 'key'} in devices.json; run the wizard again at home`);
        continue;
      }
      this.devices.set(dev.id, {
        id: dev.id, key: dev.key, ip: dev.ip, version: dev.version || '3.3', tuyaName: dev.name, ...d,
      });
    }
    if (this.#adopt()) this.#save();
    for (const id of this.states.keys()) if (!this.devices.has(id)) this.states.delete(id);
    this.#sendDevices();
    this.emit('change', this.view());
    return this.view();
  }

  /**
   * Pairing a device again gives it a new id (and key). A new device with the same
   * name in the Tuya app as one we know, whose old id is gone, takes over its room and name.
   */
  #adopt() {
    let changed = false;
    const known = this.config.devices;
    for (const dev of this.devices.values()) {
      if (known[dev.id]) continue;
      const old = Object.entries(known).find(([id, c]) => !this.devices.has(id) && c.tuyaName === dev.tuyaName);
      if (old) {
        this.log.info(`lights: ${dev.tuyaName} was paired again (${old[0]} -> ${dev.id}), keeping its room`);
        delete known[old[0]];
        for (const c of Object.values(known)) if (c.onWith === old[0]) c.onWith = dev.id;
      }
      // Its settings (schedule, onWith, mode) come along too.
      known[dev.id] = {
        ...old?.[1], name: old?.[1].name ?? dev.tuyaName, room: old?.[1].room ?? null, tuyaName: dev.tuyaName,
      };
      changed = true;
    }
    return changed;
  }

  #save() {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  start() {
    if (!this.enabled) return this.log.info('lights: switched off in config.json');
    try {
      this.load();
    } catch (e) {
      return this.log.warn('lights:', e.message);
    }
    if (!this.devices.size) return this.log.info('lights: no devices (data/tuya/devices.json)');
    this.#spawn();
    this.autoTimer = setInterval(() => this.#auto(), AUTO_EVERY);
    this.autoTimer.unref();
    this.scheduleTimer = setInterval(() => {
      this.#schedule();
      this.#onWithAtDusk();
    }, SCHEDULE_EVERY);
    this.scheduleTimer.unref();
    this.wakeTimer = setInterval(() => this.#wake(), WAKE_EVERY);
    this.wakeTimer.unref();
  }

  /** Today's sunrise and sunset at the weather place, as ISO times; null without a place. */
  #sun() {
    const place = this.getPlace();
    const t = place && sunTimes(new Date(), place.lat, place.lon);
    return t ? { rise: t.rise.toISOString(), set: t.set.toISOString() } : null;
  }

  /**
   * Devices on a schedule ("sun": on from sunset to sunrise, while someone's
   * home; and for ARRIVE_ON after coming home, whatever the time). Acts when
   * what the schedule wants changes (and once at the start), so switching one by
   * hand in between holds until the next sunset, sunrise, arrival or leaving.
   */
  #schedule(ids = this.devices.keys()) {
    if (!this.ready) return;
    const place = this.getPlace();
    const dark = this.#darkNow();
    const welcome = Date.now() < this.welcomeUntil;
    if (!place && !welcome && !this.scheduled.size) return;
    const want = (dark || welcome) && this.isHome();
    for (const id of ids) {
      if (this.config.devices[id]?.schedule !== 'sun' || !this.states.get(id)?.online) continue;
      if (this.scheduled.get(id) === want) continue;
      const was = this.scheduled.get(id);
      this.scheduled.set(id, want);
      if (this.states.get(id)?.state?.on === want) continue;
      const why = want ? (dark ? 'on (dark, someone home)' : 'on (came home, for 30 min)')
        : !this.isHome() ? 'off (nobody home)' : was && Date.now() - this.welcomeUntil < 2 * SCHEDULE_EVERY ? 'off (30 min after coming home)' : 'off (sunrise)';
      this.log.info(`lights: ${this.#name(id)} ${why}`);
      this.setDevice(id, { on: want, fade: 3 });
    }
  }

  /**
   * "onWith": a device with `"onWith": "<trigger id>"` in data/lights.json comes
   * on when the trigger comes online after dark (sunset to sunrise, someone
   * home), or when it gets dark while the trigger is online; at sunrise it goes
   * off. The trigger going offline changes nothing; switched off by hand it
   * stays off until the next such moment.
   */
  #onWith(trigger, why) {
    for (const [id, conf] of Object.entries(this.config.devices)) {
      if (conf.onWith !== trigger || !this.devices.has(id)) continue;
      const { online, state = {} } = this.states.get(id) ?? {};
      if (!online || state.on) continue;
      this.log.info(`lights: ${this.#name(id)} on (${why})`);
      this.setDevice(id, { on: true, fade: 1 });
    }
  }

  #darkNow() {
    const place = this.getPlace();
    return !!place && isDark(new Date(), place.lat, place.lon);
  }

  /**
   * Sunset: each "onWith" trigger that's online then switches its lights on.
   * Sunrise: the "onWith" lights go off, like the fairy lights (not while the
   * wake-up light runs in them).
   */
  #onWithAtDusk() {
    if (!this.ready) return;
    const dark = this.#darkNow();
    const was = this.wasDark;
    this.wasDark = dark;
    if (!dark && was === true) {
      for (const [id, conf] of Object.entries(this.config.devices)) {
        const { online, state = {} } = this.states.get(id) ?? {};
        if (!conf.onWith || !this.devices.has(id) || !online || !state.on || this.#waking(id)) continue;
        this.log.info(`lights: ${this.#name(id)} off (sunrise)`);
        this.setDevice(id, { on: false, fade: 3 });
      }
      return;
    }
    const dusk = dark && was === false; // not at the start: a restart isn't sunset
    if (!dusk || !this.isHome()) return;
    const triggers = new Set(Object.values(this.config.devices).map((c) => c.onWith).filter(Boolean));
    for (const t of triggers) if (this.states.get(t)?.online) this.#onWith(t, `sunset, ${this.#name(t)} is on`);
  }

  #isAuto(id) {
    return this.devices.get(id)?.kind === 'bulb' && this.config.devices[id]?.mode !== 'manual';
  }

  /** Whether the wake-up light runs in this bulb now (its rise or its hold). */
  #waking(id) {
    const wake = this.config.wake;
    return !!wake && !this.config.wakeOff && this.config.devices[id]?.room === wake.room
      && !!wakeLook(Date.now(), Date.parse(wake.at));
  }

  /** The AUTO look now, for a bulb (its wake-up light, if it's on) or in general. */
  #look(id) {
    const wake = this.config.wake;
    if (id && wake && !this.config.wakeOff && this.config.devices[id]?.room === wake.room) {
      const look = wakeLook(Date.now(), Date.parse(wake.at));
      if (look) return look;
    }
    const place = this.getPlace();
    const now = new Date();
    return daylightLook(now, this.config.daylight ?? DAYLIGHT, place && sunTimes(now, place.lat, place.lon));
  }

  /**
   * The wake-up light: from half an hour before the alarm, each bulb in the wake
   * room (back in AUTO: a new day) is switched on at the first look and gets one
   * long fade to the last, ending at the alarm. Bulbs that come online later
   * join in where the curve is then. Switched off meanwhile, a bulb stays off.
   */
  #wake() {
    const wake = this.config.wake;
    if (!wake || !this.ready) return;
    const at = Date.parse(wake.at);
    const now = Date.now();
    if ((this.config.wakeOff || !this.isHome()) && now < at + WAKE_HOLD) return; // switched off, or nobody to wake
    if (now >= at + WAKE_HOLD) {
      delete this.config.wake;
      this.#save();
      this.emit('change', this.view());
      return;
    }
    if (now < at - WAKE_LEAD || now >= at) return;
    if (this.wakeStarted.at !== wake.at) this.wakeStarted = { at: wake.at, ids: new Set() };
    for (const id of this.#roomDevices(wake.room) ?? []) {
      const dev = this.devices.get(id);
      if (dev.kind !== 'bulb' || this.wakeStarted.ids.has(id) || !this.states.get(id)?.online) continue;
      this.wakeStarted.ids.add(id);
      if (this.config.devices[id]?.mode === 'manual') this.#setMode(id, 'auto');
      this.log.info(`lights: wake-up light, ${this.#name(id)} until ${new Date(at).toLocaleTimeString()}`);
      const from = this.#look(id);
      this.switchedOn.set(id, at + 5000);
      this.busy.set(id, at);
      if (!this.states.get(id)?.state?.on) {
        this.#send({
          cmd: 'set', id, target: this.#target(dev, { on: true, color: from, brightness: from.brightness }), fade: 0,
        });
      }
      const target = this.#target(dev, { on: true, color: WAKE_TO, brightness: WAKE_TO.brightness });
      this.#send({
        cmd: 'set', id, target, fade: Math.min(MAX_FADE, Math.max(1, (at - now) / 1000)),
      });
    }
  }

  /**
   * The alarm for the wake-up light, from the phone's evening shortcut:
   * { time: '07:30' } (or several, one per line) or { times: [...] } (the next one
   * counts; null or [] clears it), and optionally { room }. { enabled: false }
   * switches the wake-up light off (alarms still arrive and are kept, nothing
   * lights up), { enabled: true } on again; on its own or with a time.
   */
  setWake({
    time, times, enabled, room = this.config.wake?.room ?? WAKE_ROOM,
  } = {}) {
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw badRequest('enabled must be true or false');
      this.#setWakeEnabled(enabled);
      if (time === undefined && times === undefined) return { ok: true, wake: this.#wakeView(), enabled };
    }
    if (!this.config.rooms.some((r) => r.id === room)) throw badRequest('No such room');
    if (time === undefined && times === undefined) throw badRequest("Send { time: '07:30' }, or { time: null } to clear, or { enabled: true/false }");
    // Only null (or []) clears: an empty time is a shortcut whose variable came out empty.
    let list = times !== undefined ? times : time === null ? [] : [time];
    // Several times in one text (one per line, as a shortcut joins a list): each counts.
    if (typeof time === 'string' && !/^\d{4}-\d{2}-\d{2}T/.test(time)) {
      const found = time.match(/\d{1,2}:\d{2}(\s*[ap]\.?\s*m\.?)?/gi);
      if (found?.length > 1) list = found;
    }
    if (!Array.isArray(list) || list.length > 50) throw badRequest('times must be a list of times');
    const next = list.map((t) => nextAlarm(t)).filter(Boolean).sort((a, b) => a - b)[0];
    if (list.length && !next) throw badRequest("No time understood, or it's past: send e.g. '07:30'");
    if (next) this.config.wake = { at: next.toISOString(), room };
    else delete this.config.wake;
    this.log.info(next ? `lights: wake-up light set for ${next.toLocaleString()}` : 'lights: wake-up light cleared');
    this.#save();
    // The alarm comes from the bedtime shortcut: the room's lights go off (unless
    // the wake-up light is about to start anyway).
    if (next && next - Date.now() > WAKE_LEAD && this.ready) {
      for (const id of this.#roomDevices(room)) {
        if (!this.states.get(id)?.state?.on) continue;
        this.log.info(`lights: ${this.#name(id)} off (bedtime)`);
        this.setDevice(id, { on: false, fade: 5 });
      }
    }
    this.#wake(); // an alarm less than half an hour away starts now
    this.emit('change', this.view());
    return { ok: true, wake: this.#wakeView(), enabled: !this.config.wakeOff };
  }

  /**
   * The wake-up light on or off (web app, Apple Home, POST /api/wake { enabled }).
   * Switched off while it runs, the room's bulbs keep their light and go back to AUTO's day curve.
   */
  #setWakeEnabled(on) {
    if (!this.config.wakeOff === on) return;
    if (on) delete this.config.wakeOff;
    else this.config.wakeOff = true;
    const running = [...this.wakeStarted.ids];
    this.wakeStarted = { at: null, ids: new Set() };
    this.log.info(`lights: wake-up light ${on ? 'on' : 'off'}`);
    if (!on && running.length) {
      // Its long fade is cut short: to the day curve's look instead.
      for (const id of running) this.busy.delete(id);
      this.#auto(running, AUTO_ON_FADE);
    }
    this.#save();
    this.#wake(); // switched on in the half hour before the alarm: starts now
    this.emit('change', this.view());
  }

  #wakeView() {
    const wake = this.config.wake;
    if (!wake) return null;
    const at = Date.parse(wake.at);
    return { at: wake.at, room: wake.room, active: !this.config.wakeOff && Date.now() >= at - WAKE_LEAD };
  }

  /** Brings every bulb in AUTO that's on to the time of day's look. */
  #auto(ids = this.devices.keys(), fade = AUTO_FADE) {
    if (!this.ready) return;
    for (const id of ids) {
      const dev = this.devices.get(id);
      const { h, s, brightness } = this.#look(id);
      const { online, state = {} } = this.states.get(id) ?? {};
      if (!this.#isAuto(id) || !online || !state.on) continue;
      if ((this.busy.get(id) ?? 0) > Date.now()) continue; // a fade still runs: next time
      const there = state.mode === 'colour' && Math.abs((state.h ?? 0) - h) < 2
        && Math.abs((state.s ?? 0) - s * 10) < 20 && Math.abs((state.v ?? 0) - brightness * 10) < 20;
      if (there) continue;
      const target = this.#target(dev, { color: { h, s }, brightness });
      delete target.on; // never switches a light on
      this.busy.set(id, Date.now() + fade * 1000);
      this.#send({
        cmd: 'set', id, target, fade,
      });
    }
  }

  #spawn() {
    const proc = spawn(python(), [WORKER], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.worker = proc;
    readline.createInterface({ input: proc.stdout }).on('line', (line) => this.#onLine(line));
    readline.createInterface({ input: proc.stderr }).on('line', (line) => this.log.debug('[lights.py]', line));
    proc.on('error', (e) => this.log.warn('lights worker failed to start:', e.message));
    proc.on('exit', (code, signal) => {
      if (this.worker === proc) this.worker = null;
      this.ready = false;
      // Forgotten, not offline: the new worker's first reports aren't devices coming online ("onWith").
      this.states.clear();
      this.offlineSince.clear();
      this.emit('change', this.view());
      if (this.stopped) return;
      this.log.warn(`lights worker exited (code ${code}, signal ${signal}), restarting in ${this.restartDelay / 1000}s`);
      setTimeout(() => this.#spawn(), this.restartDelay).unref();
      this.restartDelay = Math.min(this.restartDelay * 2, 60000);
    });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.autoTimer);
    clearInterval(this.scheduleTimer);
    clearInterval(this.wakeTimer);
    this.worker?.kill();
  }

  #send(msg) {
    if (this.ready) this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  #sendDevices() {
    const devices = [...this.devices.values()].map(({
      id, key, ip, version, kind, dps,
    }) => ({
      id, key, ip, version, kind, dps,
    }));
    this.#send({ cmd: 'devices', devices });
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.log.debug('[lights.py]', line);
    }
    if (msg.ready) {
      this.ready = true;
      this.restartDelay = 2000;
      this.log.info(`lights worker ready (${this.devices.size} devices)`);
      return this.#sendDevices();
    }
    if (msg.event === 'state' && this.devices.has(msg.id)) {
      const before = this.states.get(msg.id);
      this.states.set(msg.id, { online: msg.online, state: msg.state });
      if (before?.online !== msg.online) this.log.info(`lights: ${this.#name(msg.id)} ${msg.online ? 'online' : 'offline'}`);
      if (!msg.online && before?.online !== false) this.offlineSince.set(msg.id, Date.now());
      // Came online (not the first report after a start, not back from a short Wi-Fi drop).
      const cameOnline = before && !before.online && msg.online
        && Date.now() - (this.offlineSince.get(msg.id) ?? 0) >= ON_WITH_OFFLINE;
      if (cameOnline && this.isHome() && this.#darkNow()) this.#onWith(msg.id, `${this.#name(msg.id)} came on`);
      const wasOn = before?.online && before.state?.on;
      const isOn = msg.online && msg.state?.on;
      // Just switched on in the app or at the wall: straight to the time of day.
      if (isOn && !wasOn && !((this.switchedOn.get(msg.id) ?? 0) > Date.now())) this.#auto([msg.id], AUTO_ON_FADE);
      this.emit('change', this.view());
    }
    if (msg.event === 'state' && msg.online) this.#schedule([msg.id]);
    if (msg.event === 'ip' && this.devices.has(msg.id)) this.#rememberIp(msg.id, msg.ip);
  }

  /** A device moved: written back to devices.json, so the next start finds it right away. */
  #rememberIp(id, ip) {
    this.devices.get(id).ip = ip;
    try {
      const tuya = readJson(TUYA_FILE, []);
      const list = Array.isArray(tuya) ? tuya : tuya.devices;
      const dev = list.find((d) => d.id === id);
      if (dev) dev.ip = ip;
      fs.writeFileSync(TUYA_FILE, JSON.stringify(tuya, null, 4));
    } catch (e) {
      this.log.warn('lights: saving the new IP failed:', e.message);
    }
  }

  #name(id) {
    return this.config.devices[id]?.name ?? id;
  }

  /** Everything, for the web app and /api/lights. Values in percent; colour as { h, s }. */
  view() {
    const devices = [...this.devices.values()].map((dev) => {
      const conf = this.config.devices[dev.id] ?? {};
      const { online = false, state = {} } = this.states.get(dev.id) ?? {};
      const out = {
        id: dev.id, name: conf.name ?? dev.tuyaName, room: conf.room ?? null, kind: dev.kind, online, on: !!state.on,
      };
      if (dev.kind === 'bulb') {
        const colour = state.mode === 'colour';
        out.auto = this.#isAuto(dev.id);
        out.mode = colour ? 'colour' : 'white';
        out.brightness = Math.round((colour ? state.v ?? 1000 : state.bright ?? 1000) / 10);
        out.temperature = Math.round((state.temp ?? 0) / 10);
        out.color = { h: state.h ?? 0, s: Math.round((state.s ?? 1000) / 10) };
      } else {
        for (const k of ['power', 'current', 'voltage', 'energy']) if (state[k] !== undefined) out[k] = state[k];
      }
      out.schedule = conf.schedule ?? null;
      out.onWith = conf.onWith ?? null;
      return out;
    });
    return {
      devices,
      rooms: this.config.rooms.map((r) => ({ ...r, devices: devices.filter((d) => d.room === r.id).map((d) => d.id) })),
      scenes: this.config.scenes.map(({ id, name }) => ({ id, name })),
      auto: this.#look(), // what AUTO looks like now
      sun: this.#sun(),
      wake: this.#wakeView(),
      wakeEnabled: !this.config.wakeOff,
    };
  }

  /**
   * One device: { on, brightness (1-100), temperature (0-100, warm to cold),
   * color ('#rrggbb' or { h, s }), auto, fade (seconds) }, each optional. Setting a
   * brightness, temperature or colour turns the light on and makes it MANUAL;
   * `auto: true` makes it AUTO again (it follows the time of day, §4). Plugs only take `on`.
   */
  setDevice(id, change) {
    const dev = this.devices.get(id);
    if (!dev) throw Object.assign(new Error('No such light'), { status: 404 });
    const fade = change.fade === undefined ? (change.auto ? 2 : 0) : Number(change.fade);
    if (!Number.isFinite(fade) || fade < 0 || fade > MAX_FADE) throw badRequest(`fade must be 0-${MAX_FADE} seconds`);
    if (change.auto !== undefined && typeof change.auto !== 'boolean') throw badRequest('auto must be true or false');
    if (!this.ready) throw Object.assign(new Error('Lights are not running'), { status: 503 });
    const byHand = change.brightness !== undefined || change.temperature !== undefined || change.color !== undefined;
    if (dev.kind === 'bulb') {
      if (change.auto !== undefined) this.#setMode(id, change.auto ? 'auto' : 'manual');
      else if (byHand) this.#setMode(id, 'manual');
    }
    const wasOn = this.states.get(id)?.state?.on;
    let target = this.#target(dev, this.#isAuto(id) ? { on: change.on } : change);
    if (this.#isAuto(id) && (target.on ?? wasOn)) {
      // AUTO: the time of day's look, also when switched on from here (a report
      // reacting to it would cut the fade short).
      const { h, s, brightness } = this.#look(id);
      target = this.#target(dev, { on: change.on, color: { h, s }, brightness });
      if (change.on === undefined) delete target.on;
    }
    if (dev.kind === 'bulb' && target.on && !wasOn) this.switchedOn.set(id, Date.now() + (fade + 5) * 1000);
    if (!Object.keys(target).length) return { ok: true, online: this.states.get(id)?.online ?? false };
    this.busy.set(id, Date.now() + fade * 1000);
    this.#send({
      cmd: 'set', id, target, fade,
    });
    return { ok: true, online: this.states.get(id)?.online ?? false };
  }

  /** AUTO or MANUAL, kept in data/lights.json (only MANUAL is written down). */
  #setMode(id, mode) {
    const conf = this.config.devices[id];
    if (!conf || (conf.mode === 'manual') === (mode === 'manual')) return;
    if (mode === 'manual') conf.mode = 'manual';
    else delete conf.mode;
    this.log.info(`lights: ${this.#name(id)} ${mode === 'manual' ? 'MANUAL' : 'AUTO'}`);
    this.#save();
    this.emit('change', this.view());
  }

  #target(dev, { on, brightness, temperature, color }) {
    const target = {};
    if (on !== undefined) {
      if (typeof on !== 'boolean') throw badRequest('on must be true or false');
      target.on = on;
    }
    if (dev.kind !== 'bulb') return target;
    const state = this.states.get(dev.id)?.state ?? {};
    if (temperature !== undefined) {
      if (!Number.isFinite(temperature)) throw badRequest('temperature must be 0-100');
      target.mode = 'white';
      target.temp = clamp(Math.round(temperature * 10), 0, 1000);
    }
    if (color !== undefined) {
      const hs = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? hexToHs(color) : color;
      if (!Number.isFinite(hs?.h) || !Number.isFinite(hs?.s)) throw badRequest("color must be '#rrggbb' or { h, s }");
      target.mode = 'colour';
      target.h = clamp(Math.round(hs.h), 0, 360) % 360;
      target.s = clamp(Math.round(hs.s * 10), 0, 1000);
    }
    const mode = target.mode ?? (state.mode === 'colour' ? 'colour' : 'white');
    if (brightness !== undefined) {
      if (!Number.isFinite(brightness)) throw badRequest('brightness must be 1-100');
      target[mode === 'colour' ? 'v' : 'bright'] = clamp(Math.round(brightness * 10), 10, 1000);
    } else if (target.mode === 'colour' && state.mode !== 'colour') {
      target.v = state.bright ?? 1000; // white to colour keeps the brightness
    } else if (target.mode === 'white' && state.mode === 'colour') {
      target.bright = state.v ?? 1000;
    }
    if (on === undefined && (brightness !== undefined || temperature !== undefined || color !== undefined)) target.on = true;
    return target;
  }

  /** Every light in a room ("*": all of them). */
  setRoom(room, change) {
    const ids = this.#roomDevices(room);
    if (!ids) throw Object.assign(new Error('No such room'), { status: 404 });
    for (const id of ids) this.setDevice(id, change);
    return { ok: true, devices: ids.length };
  }

  #roomDevices(room) {
    if (room === '*') return [...this.devices.keys()];
    if (!this.config.rooms.some((r) => r.id === room)) return null;
    return [...this.devices.keys()].filter((id) => this.config.devices[id]?.room === room);
  }

  scene(id) {
    const scene = this.config.scenes.find((s) => s.id === id);
    if (!scene) throw Object.assign(new Error('No such scene'), { status: 404 });
    // "*" first, so a room named in the same scene wins.
    const entries = Object.entries(scene.set).sort(([a], [b]) => (a === '*' ? -1 : b === '*' ? 1 : 0));
    const plan = new Map();
    for (const [room, change] of entries) for (const devId of this.#roomDevices(room) ?? []) plan.set(devId, change);
    for (const [devId, change] of plan) this.setDevice(devId, { fade: scene.fade ?? 0, ...change });
    this.log.info(`lights: scene ${scene.name}`);
    return { ok: true, devices: plan.size };
  }

  /** The last one left (src/presence.js), or POST /api/off: every light off. */
  allOff(why = 'nobody home') {
    this.welcomeUntil = 0;
    if (!this.ready) return { ok: false };
    let n = 0;
    for (const id of this.devices.keys()) {
      const { online, state = {} } = this.states.get(id) ?? {};
      if (!online || !state.on) continue;
      this.setDevice(id, { on: false, fade: 2 });
      n++;
    }
    this.log.info(`lights: ${why}, ${n} off`);
    return { ok: true, devices: n };
  }

  /**
   * The first one home: the scheduled lights (fairy lights) come on for half an
   * hour whatever the time, then their schedule decides (on after dark, else
   * off); after dark the arrival room's bulbs come on too, in AUTO.
   */
  arrived(room = this.config.arriveRoom ?? ARRIVE_ROOM) {
    this.welcomeUntil = Date.now() + ARRIVE_ON;
    if (!this.ready) return;
    this.#schedule();
    const place = this.getPlace();
    if (!place || !isDark(new Date(), place.lat, place.lon)) return;
    for (const id of this.#roomDevices(room) ?? []) {
      const { online, state = {} } = this.states.get(id) ?? {};
      if (this.devices.get(id).kind !== 'bulb' || !online || state.on) continue;
      this.log.info(`lights: ${this.#name(id)} on (someone came home)`);
      this.setDevice(id, { on: true, fade: 1 });
    }
  }

  /** A device's name, room, schedule and "onWith" trigger (a device id, or null). */
  configure(id, {
    name, room, schedule, onWith,
  }) {
    const conf = this.config.devices[id];
    if (!conf) throw Object.assign(new Error('No such light'), { status: 404 });
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 40) throw badRequest('name must be 1-40 characters');
      conf.name = name.trim();
    }
    if (room !== undefined) {
      if (room !== null && !this.config.rooms.some((r) => r.id === room)) throw badRequest('No such room');
      conf.room = room;
    }
    if (schedule !== undefined) {
      if (schedule !== null && schedule !== 'sun') throw badRequest("schedule must be 'sun' or null");
      if (schedule) conf.schedule = schedule;
      else delete conf.schedule;
      this.scheduled.delete(id);
      this.#schedule([id]); // takes effect now
    }
    if (onWith !== undefined) {
      if (onWith !== null && (!this.config.devices[onWith] || onWith === id)) throw badRequest('onWith must be another device id or null');
      if (onWith) conf.onWith = onWith;
      else delete conf.onWith;
    }
    this.#save();
    this.emit('change', this.view());
    return { ok: true };
  }

  /** After running the wizard again: reads both files, and starts the worker if it wasn't running. */
  reload() {
    if (!this.enabled) throw Object.assign(new Error('Lights are switched off in config.json'), { status: 409 });
    const view = this.load();
    if (!this.worker && this.devices.size) this.#spawn();
    this.#send({ cmd: 'refresh' });
    return view;
  }
}
