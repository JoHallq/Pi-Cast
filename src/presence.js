import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'presence.json');
const POLL = 30 * 1000;
// iPhones drop off the Wi-Fi now and then while asleep: away only after this long unseen.
const AWAY_AFTER = 10 * 60 * 1000;
const TIMEOUT = 5000;
const HOSTS = 'urn:dslforum-org:service:Hosts:1';

/**
 * Who's home (docs/SMART-HOME.md §3): each person's phone, by its Wi-Fi MAC,
 * asked of the Fritzbox over TR-064 every 30 s (its host list answers without
 * a login). Away after 10 minutes unseen; an iPhone Shortcut can say "home"
 * at once (seen()). Nobody configured: always someone home.
 *
 * Emits 'arrive' { person, first } and 'leave' { person, last }, and 'change'
 * with view().
 */
export default class Presence extends EventEmitter {
  constructor({ config, log }) {
    super();
    this.log = log;
    this.fritzbox = config.fritzbox ?? 'fritz.box';
    this.people = []; // { id, name, mac }
    this.state = new Map(); // id -> { home, since, lastSeen }
    this.error = null; // the Fritzbox's, while it doesn't answer
    this.timer = null;
    this.startedAt = Date.now();
  }

  start() {
    this.#load();
    this.#poll();
  }

  stop() {
    clearTimeout(this.timer);
  }

  #load() {
    try {
      const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      this.people = Array.isArray(data.people) ? data.people.filter((p) => p.id && p.mac) : [];
    } catch {
      this.people = [];
    }
    for (const p of this.people) {
      // Until the first answer: home, as if just seen, so a restart doesn't count as leaving.
      if (!this.state.has(p.id)) this.state.set(p.id, { home: true, since: null, lastSeen: this.startedAt });
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, `${JSON.stringify({ people: this.people }, null, 2)}\n`);
  }

  /** At least one person home, or nobody set up. */
  someoneHome() {
    return !this.people.length || [...this.state.values()].some((s) => s.home);
  }

  view() {
    return {
      configured: this.people.length > 0,
      home: this.someoneHome(),
      error: this.error,
      people: this.people.map((p) => {
        const s = this.state.get(p.id) ?? {};
        return {
          id: p.id, name: p.name, mac: p.mac, home: !!s.home, since: s.since, lastSeen: s.lastSeen ? new Date(s.lastSeen).toISOString() : null,
        };
      }),
    };
  }

  async #poll() {
    clearTimeout(this.timer);
    if (this.people.length) {
      let error = null;
      for (const p of this.people) {
        try {
          if (await this.#active(p.mac)) this.#seen(p.id);
          else this.#check(p.id);
        } catch (e) {
          error = e.message; // no answer says nothing about the phone: keep the state
        }
      }
      if (error !== this.error) {
        if (error) this.log.warn('presence: Fritzbox:', error);
        else if (this.error) this.log.info('presence: Fritzbox answers again');
        this.error = error;
        this.emit('change', this.view());
      }
    }
    this.timer = setTimeout(() => this.#poll(), POLL);
    this.timer.unref();
  }

  /** Whether the Fritzbox has this MAC on its network now. */
  async #active(mac) {
    const body = await soap(this.fritzbox, 'GetSpecificHostEntry', `<NewMACAddress>${mac}</NewMACAddress>`);
    if (/NoSuchEntry|<errorCode>714</.test(body)) return false;
    const active = body.match(/<NewActive>(\d)<\/NewActive>/);
    if (!active) throw new Error(`unexpected answer: ${body.slice(0, 120)}`);
    return active[1] === '1';
  }

  #seen(id) {
    const s = this.state.get(id);
    s.lastSeen = Date.now();
    if (s.home) return;
    const first = !this.someoneHome();
    s.home = true;
    s.since = new Date().toISOString();
    const person = this.people.find((p) => p.id === id);
    this.log.info(`presence: ${person.name} is home${first ? ' (first)' : ''}`);
    this.emit('arrive', { person, first });
    this.emit('change', this.view());
  }

  #check(id) {
    const s = this.state.get(id);
    if (!s.home || Date.now() - s.lastSeen < AWAY_AFTER) return;
    s.home = false;
    s.since = new Date().toISOString();
    const person = this.people.find((p) => p.id === id);
    const last = !this.someoneHome();
    this.log.info(`presence: ${person.name} left${last ? ' (last one)' : ''}`);
    this.emit('leave', { person, last });
    this.emit('change', this.view());
  }

  /** "I'm home", from a Shortcut when the phone joins the Wi-Fi: { person: id or name }. */
  arrived(who) {
    const person = this.#find(who);
    this.#seen(person.id);
    return { ok: true, home: true };
  }

  #find(who) {
    const key = String(who ?? '').trim().toLowerCase();
    const person = this.people.find((p) => p.id === key || p.name.toLowerCase() === key);
    if (!person) throw Object.assign(new Error('No such person'), { status: 404 });
    return person;
  }

  /** Adds a person with their phone's Wi-Fi MAC; home at once if the phone is. */
  add({ name, mac }) {
    if (typeof name !== 'string' || !name.trim() || name.length > 30) throw badRequest('name must be 1-30 characters');
    const m = String(mac ?? '').trim().toUpperCase().replace(/-/g, ':');
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(m)) throw badRequest('mac must look like AA:BB:CC:DD:EE:FF');
    if (this.people.some((p) => p.mac === m)) throw badRequest('That phone is already there');
    const id = slug(name, this.people);
    this.people.push({ id, name: name.trim(), mac: m });
    this.state.set(id, { home: true, since: null, lastSeen: Date.now() });
    this.#save();
    this.log.info(`presence: added ${name.trim()} (${m})`);
    this.#poll();
    this.emit('change', this.view());
    return this.view();
  }

  remove(id) {
    const person = this.#find(id);
    this.people = this.people.filter((p) => p !== person);
    this.state.delete(person.id);
    this.#save();
    this.log.info(`presence: removed ${person.name}`);
    this.emit('change', this.view());
    return this.view();
  }

  /** The devices on the network now, from the Fritzbox, phones first: to pick one to add. */
  async devices() {
    const count = Number((await soap(this.fritzbox, 'GetHostNumberOfEntries', '')).match(/<NewHostNumberOfEntries>(\d+)/)?.[1] ?? 0);
    const out = [];
    for (let i = 0; i < Math.min(count, 300); i++) {
      const b = await soap(this.fritzbox, 'GetGenericHostEntry', `<NewIndex>${i}</NewIndex>`);
      const get = (k) => b.match(new RegExp(`<${k}>([^<]*)</${k}>`))?.[1] ?? '';
      if (get('NewActive') !== '1' || !get('NewMACAddress')) continue;
      out.push({ name: get('NewHostName'), mac: get('NewMACAddress'), ip: get('NewIPAddress') });
    }
    const phone = (d) => (/iphone|phone|galaxy|pixel|^s\d\d/i.test(d.name) ? 0 : 1);
    return out.sort((a, b) => phone(a) - phone(b) || a.name.localeCompare(b.name));
  }
}

async function soap(host, action, args) {
  const res = await fetch(`http://${host}:49000/upnp/control/hosts`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SoapAction: `${HOSTS}#${action}` },
    body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${HOSTS}">${args}</u:${action}></s:Body></s:Envelope>`,
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const body = await res.text();
  if (!res.ok && !/<errorCode>714</.test(body)) throw new Error(`HTTP ${res.status}`);
  return body;
}

function slug(name, people) {
  const base = name.trim().toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || crypto.randomBytes(3).toString('hex');
  let id = base;
  for (let i = 2; people.some((p) => p.id === id); i++) id = `${base}-${i}`;
  return id;
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
