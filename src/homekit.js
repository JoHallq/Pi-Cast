import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import {
  Accessory, Bridge, Categories, Characteristic, ColorUtils, HAPStatus, HAPStorage, HapStatusError,
  MDNSAdvertiser, Service, uuid,
} from '@homebridge/hap-nodejs';
import { DATA_DIR } from './config.js';

const DIR = path.join(DATA_DIR, 'homekit');
const IDENTITY_FILE = path.join(DIR, 'identity.json');
const PORT = 51826; // HAP's usual port; fixed, so a firewall rule can name it
// HomeKit's colour temperature in mired (140 cold to 500 warm); ours 0 (warm) to 100 (cold).
const MIRED_COLD = 140;
const MIRED_WARM = 500;
// HomeKit sends hue, saturation, brightness and on/off as separate writes of one
// request; they're gathered this long and sent to the light as one change.
const GATHER = 40;
const SCENE_RESET = 1000; // a scene's switch flips back off after this

const toMired = (t) => Math.round(MIRED_WARM - (t / 100) * (MIRED_WARM - MIRED_COLD));
const fromMired = (m) => Math.round(((MIRED_WARM - m) / (MIRED_WARM - MIRED_COLD)) * 100);
const offline = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);

/**
 * pi-cast as a HomeKit bridge (docs/SMART-HOME.md §8.3): every light from
 * src/lights.js in Apple Home and Siri, one "Automatik" switch per room, and
 * pi-cast's scenes as switches. pi-cast stays the brain: Home only sends
 * changes through Lights, so AUTO and MANUAL work as in the web app (on and
 * off keep AUTO; brightness, colour or temperature make a bulb MANUAL).
 *
 * Emits 'change' with view() when the pairing changes.
 */
export default class HomeKit extends EventEmitter {
  constructor({ lights, log, name = 'pi-cast' }) {
    super();
    this.lights = lights;
    this.log = log;
    this.name = name;
    this.bridge = null;
    this.identity = null;
    this.qr = null;
    this.accessories = new Map(); // key -> { accessory, update(view) }
    this.pending = new Map(); // light id -> gathered change from Home
    this.signature = '';
  }

  async start() {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      HAPStorage.setCustomStoragePath(DIR);
      this.identity = loadIdentity();
      await this.#publish();
      this.lights.on('change', (view) => this.#sync(view));
    } catch (e) {
      this.log.warn('homekit: not started:', e.message);
    }
  }

  async #publish() {
    const { username, pincode, setupID } = this.identity;
    this.bridge = new Bridge(this.name, uuid.generate(`pi-cast:bridge:${username}`));
    this.bridge.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'pi-cast')
      .setCharacteristic(Characteristic.Model, 'Raspberry Pi')
      .setCharacteristic(Characteristic.SerialNumber, username);
    this.bridge.on('paired', () => this.#changed('paired'));
    this.bridge.on('unpaired', () => this.#changed('unpaired'));
    this.#sync(this.lights.view(), true);
    await this.bridge.publish({
      username,
      pincode,
      setupID,
      port: PORT,
      category: Categories.BRIDGE,
      // avahi-daemon already answers mDNS on the Pi (AirPlay); a second stack on 5353 would fight it.
      advertiser: MDNSAdvertiser.AVAHI,
      addIdentifyingMaterial: false,
    });
    this.qr = await QRCode.toString(this.bridge.setupURI(), { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
    this.log.info(`homekit: bridge up on port ${PORT}, ${this.paired() ? 'paired' : `setup code ${pincode}`}`);
  }

  #changed(what) {
    this.log.info(`homekit: ${what}`);
    this.emit('change', this.view());
  }

  paired() {
    return !!this.bridge?._accessoryInfo?.paired();
  }

  /** For the web app: whether it runs and is paired, and the setup code with its QR code (SVG). */
  view() {
    if (!this.bridge) return { running: false };
    const paired = this.paired();
    return {
      running: true, paired, code: paired ? null : this.identity.pincode, qr: paired ? null : this.qr,
    };
  }

  /**
   * Forgets every pairing and starts as a new bridge (new id and code): for when
   * Apple Home lost it without removing it, or it has to be added to another home.
   */
  async reset() {
    if (!this.bridge) throw Object.assign(new Error('HomeKit is not running'), { status: 503 });
    await this.bridge.destroy(); // unpublishes and forgets its pairings
    this.bridge = null;
    this.accessories.clear();
    this.signature = '';
    for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f), { recursive: true, force: true });
    this.identity = loadIdentity();
    await this.#publish();
    this.#changed('reset');
    return this.view();
  }

  async stop() {
    await this.bridge?.unpublish();
  }

  // --- Accessories ---

  /** Builds accessories for new lights, rooms and scenes, removes gone ones, and updates the rest. */
  #sync(view, initial = false) {
    if (!this.bridge) return;
    const wanted = this.#wanted(view);
    const signature = [...wanted.keys()].sort().join('|');
    if (signature !== this.signature) {
      const added = [];
      for (const [key, make] of wanted) {
        if (this.accessories.has(key)) continue;
        const entry = make();
        this.accessories.set(key, entry);
        added.push(entry.accessory);
      }
      const removed = [];
      for (const [key, entry] of this.accessories) {
        if (wanted.has(key)) continue;
        this.accessories.delete(key);
        removed.push(entry.accessory);
      }
      if (added.length) this.bridge.addBridgedAccessories(added);
      if (removed.length) this.bridge.removeBridgedAccessories(removed);
      if (!initial && (added.length || removed.length)) this.log.info(`homekit: ${added.length} added, ${removed.length} removed`);
      this.signature = signature;
    }
    for (const entry of this.accessories.values()) entry.update(view);
  }

  /** key -> a function making its accessory: each light, each room's Automatik switch, each scene. */
  #wanted(view) {
    const wanted = new Map();
    const roomName = (id) => view.rooms.find((r) => r.id === id)?.name;
    for (const dev of view.devices) {
      // Two lamps can share a name in different rooms ("Deckenlampe"): the room
      // goes first, and the Home app drops it again once the lamp is in that room.
      const name = cleanName([roomName(dev.room), dev.name].filter(Boolean).join(' '));
      wanted.set(`light:${dev.id}:${dev.kind}`, () => (dev.kind === 'bulb' ? this.#bulb(dev.id, name) : this.#plug(dev.id, name)));
    }
    for (const room of view.rooms) {
      const bulbs = view.devices.filter((d) => d.room === room.id && d.kind === 'bulb');
      if (bulbs.length) wanted.set(`auto:${room.id}`, () => this.#roomAuto(room.id, cleanName(`${room.name} Automatik`)));
    }
    for (const scene of view.scenes) wanted.set(`scene:${scene.id}`, () => this.#scene(scene.id, cleanName(scene.name)));
    return wanted;
  }

  #accessory(key, name, category, model) {
    const accessory = new Accessory(name, uuid.generate(`pi-cast:${key}`));
    accessory.category = category;
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'pi-cast')
      .setCharacteristic(Characteristic.Model, model)
      .setCharacteristic(Characteristic.SerialNumber, key.slice(0, 64));
    return accessory;
  }

  #device(id) {
    return this.lights.view().devices.find((d) => d.id === id);
  }

  /** The light's current state for a read from Home; "no response" while it's offline. */
  #read(id, fn) {
    const dev = this.#device(id);
    if (!dev?.online) throw offline();
    return fn(dev);
  }

  #bulb(id, name) {
    const accessory = this.#accessory(`light:${id}`, name, Categories.LIGHTBULB, 'LSC Smart Connect');
    const s = accessory.addService(Service.Lightbulb, name);
    s.addOptionalCharacteristic(Characteristic.ConfiguredName);
    s.setCharacteristic(Characteristic.ConfiguredName, name);
    const look = (dev) => {
      if (dev.mode === 'colour') return { h: dev.color.h, s: dev.color.s, mired: null };
      const mired = toMired(dev.temperature);
      const { hue, saturation } = ColorUtils.colorTemperatureToHueAndSaturation(mired);
      return { h: hue, s: saturation, mired };
    };
    const chars = {
      on: s.getCharacteristic(Characteristic.On),
      brightness: s.getCharacteristic(Characteristic.Brightness),
      hue: s.getCharacteristic(Characteristic.Hue),
      saturation: s.getCharacteristic(Characteristic.Saturation),
      temperature: s.getCharacteristic(Characteristic.ColorTemperature).setProps({ minValue: MIRED_COLD, maxValue: MIRED_WARM }),
    };
    chars.on.onGet(() => this.#read(id, (d) => d.on)).onSet((v) => this.#gather(id, { on: !!v }));
    chars.brightness.onGet(() => this.#read(id, (d) => d.brightness)).onSet((v) => this.#gather(id, v > 0 ? { brightness: v } : { on: false }));
    chars.hue.onGet(() => this.#read(id, (d) => look(d).h)).onSet((v) => this.#gather(id, { h: v }));
    chars.saturation.onGet(() => this.#read(id, (d) => look(d).s)).onSet((v) => this.#gather(id, { s: v }));
    chars.temperature.onGet(() => this.#read(id, (d) => look(d).mired ?? chars.temperature.value)).onSet((v) => this.#gather(id, { mired: v }));
    const last = {};
    const push = (k, v) => {
      if (v === undefined || v === null || last[k] === v) return;
      last[k] = v;
      chars[k].updateValue(v);
    };
    return {
      accessory,
      update: (view) => {
        const dev = view.devices.find((d) => d.id === id);
        if (!dev?.online) return;
        const l = look(dev);
        push('on', dev.on);
        push('brightness', dev.brightness);
        push('hue', l.h);
        push('saturation', l.s);
        push('temperature', l.mired);
      },
    };
  }

  #plug(id, name) {
    const accessory = this.#accessory(`light:${id}`, name, Categories.OUTLET, 'LSC Power Plug');
    const s = accessory.addService(Service.Outlet, name);
    s.addOptionalCharacteristic(Characteristic.ConfiguredName);
    s.setCharacteristic(Characteristic.ConfiguredName, name);
    const on = s.getCharacteristic(Characteristic.On);
    const inUse = s.getCharacteristic(Characteristic.OutletInUse);
    on.onGet(() => this.#read(id, (d) => d.on)).onSet((v) => this.#apply(id, { on: !!v, fade: 0 }));
    inUse.onGet(() => this.#read(id, (d) => d.on && (d.power ?? 1) > 0.5));
    const last = {};
    return {
      accessory,
      update: (view) => {
        const dev = view.devices.find((d) => d.id === id);
        if (!dev?.online) return;
        const now = { on: dev.on, inUse: dev.on && (dev.power ?? 1) > 0.5 };
        if (last.on !== now.on) on.updateValue(now.on);
        if (last.inUse !== now.inUse) inUse.updateValue(now.inUse);
        Object.assign(last, now);
      },
    };
  }

  /** On while every bulb in the room follows the time of day; switching it on sets them all to AUTO. */
  #roomAuto(room, name) {
    const accessory = this.#accessory(`auto:${room}`, name, Categories.SWITCH, 'Automatik');
    const s = accessory.addService(Service.Switch, name);
    s.addOptionalCharacteristic(Characteristic.ConfiguredName);
    s.setCharacteristic(Characteristic.ConfiguredName, name);
    const bulbs = (view) => view.devices.filter((d) => d.room === room && d.kind === 'bulb');
    const allAuto = (view) => bulbs(view).every((d) => d.auto);
    const on = s.getCharacteristic(Characteristic.On);
    on.onGet(() => allAuto(this.lights.view())).onSet((v) => {
      for (const d of bulbs(this.lights.view())) this.#apply(d.id, { auto: !!v });
    });
    let last = null;
    return {
      accessory,
      update: (view) => {
        const now = allAuto(view);
        if (now !== last) on.updateValue(now);
        last = now;
      },
    };
  }

  /** A pi-cast scene ("Kino", "Gute Nacht") as a switch that runs it and flips back off. */
  #scene(id, name) {
    const accessory = this.#accessory(`scene:${id}`, name, Categories.SWITCH, 'Szene');
    const s = accessory.addService(Service.Switch, name);
    s.addOptionalCharacteristic(Characteristic.ConfiguredName);
    s.setCharacteristic(Characteristic.ConfiguredName, name);
    const on = s.getCharacteristic(Characteristic.On);
    on.onGet(() => false).onSet((v) => {
      if (!v) return;
      try {
        this.lights.scene(id);
      } catch (e) {
        this.log.warn(`homekit: scene ${id}:`, e.message);
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      } finally {
        setTimeout(() => on.updateValue(false), SCENE_RESET).unref();
      }
    });
    return { accessory, update: () => {} };
  }

  // --- Writes from Home ---

  /** Gathers the writes of one request (hue and saturation come separately) into one change. */
  #gather(id, part) {
    if (!this.#device(id)?.online) throw offline();
    const entry = this.pending.get(id) ?? { change: {}, timer: null };
    Object.assign(entry.change, part);
    entry.timer ??= setTimeout(() => {
      this.pending.delete(id);
      this.#flush(id, entry.change);
    }, GATHER);
    this.pending.set(id, entry);
  }

  #flush(id, { on, brightness, h, s, mired }) {
    const dev = this.#device(id);
    if (!dev) return;
    const change = {};
    if (on !== undefined) change.on = on;
    if (on !== false) {
      if (brightness !== undefined) change.brightness = brightness;
      if (h !== undefined || s !== undefined) {
        const base = dev.mode === 'colour' ? dev.color : { h: 0, s: 0 };
        change.color = { h: h ?? base.h, s: s ?? base.s };
      } else if (mired !== undefined) {
        change.temperature = fromMired(mired);
      }
    }
    // Switching on and off fades a little, like the web app; sliders follow at once.
    change.fade = Object.keys(change).length === 1 && on !== undefined ? 1 : 0;
    this.#apply(id, change);
  }

  #apply(id, change) {
    try {
      this.lights.setDevice(id, change);
    } catch (e) {
      this.log.warn(`homekit: ${id}:`, e.message);
    }
  }
}

/** The bridge's HomeKit id, setup code and setup id: made once, kept in data/homekit/. */
function loadIdentity() {
  try {
    const id = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8'));
    if (id.username && id.pincode && id.setupID) return id;
  } catch {
    // made below
  }
  const bytes = crypto.randomBytes(6);
  bytes[0] = (bytes[0] & 0xfe) | 0x02; // unicast, locally administered
  const identity = {
    username: [...bytes].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':'),
    pincode: setupCode(),
    setupID: Array.from(crypto.randomBytes(4), (b) => '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'[b % 36]).join(''),
  };
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(IDENTITY_FILE, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}

/** A random setup code "123-45-678", not one of those HomeKit refuses. */
export function setupCode() {
  const banned = new Set(['00000000', '11111111', '22222222', '33333333', '44444444', '55555555',
    '66666666', '77777777', '88888888', '99999999', '12345678', '87654321']);
  let digits;
  do digits = String(crypto.randomInt(0, 1e8)).padStart(8, '0');
  while (banned.has(digits));
  return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
}

/** Names HomeKit takes: letters and numbers at both ends, no symbols it rejects. */
export function cleanName(name) {
  const cleaned = String(name)
    .replace(/[^\p{L}\p{N}\p{Zs}’'&!._:;()/,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return cleaned.slice(0, 64) || 'Licht';
}
