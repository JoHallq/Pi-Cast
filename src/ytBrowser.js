import { EventEmitter } from 'node:events';

export const COLS = 4;
const FEEDS = ['home', 'subs', 'history'];
// Weiterschauen changes with every video, so it's fetched again sooner than the others.
const HISTORY_TTL_MS = 30 * 1000;

/**
 * The YouTube browser on the TV (docs/YOUTUBE-BROWSER.md, design C): lists
 * as tabs at the top (a search from the web app first, then Für dich, Abos,
 * Weiterschauen), the videos as a grid of four columns below. It stays open
 * under a video and comes back when it ends, like game night; a cast from a
 * phone closes it. Logged out, it shows the sign-in code instead.
 *
 * Keys: arrows move; ▲ from the top row reaches the tabs, where ◀ ▶ switch
 * lists; OK or ⏯ plays; Back goes from the grid to the tabs, then home.
 *
 * Events: 'change'
 */
export default class YtBrowser extends EventEmitter {
  constructor({ youtube, playback, sounds, log }) {
    super();
    Object.assign(this, { youtube, playback, sounds, log });
    this.active = false;
    this.tab = 'home';
    this.onTabs = false;
    this.search = null; // { query }
    this.lists = {}; // tab -> { items, loading, error, at }
    this.focus = {}; // tab -> index
    youtube.on('change', (state) => {
      if (state.loggedIn) this.#load(this.tab);
      this.emit('change');
    });
    playback.on('play', ({ owner }) => {
      if (owner === 'cast' && this.active) this.close();
    });
  }

  get tabs() {
    return [...(this.search ? ['search'] : []), ...FEEDS];
  }

  /** The list on screen: { items, loading, error }. */
  list(tab = this.tab) {
    return this.lists[tab] ?? { items: [], loading: true, error: false };
  }

  open({ tab = 'home' } = {}) {
    this.active = true;
    this.tab = this.tabs.includes(tab) ? tab : 'home';
    this.onTabs = false;
    this.sounds.play('open');
    if (this.youtube.state.loggedIn || this.tab === 'search') this.#load(this.tab);
    else this.#login();
    this.emit('change');
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.emit('change');
  }

  /** A search from the web app: opens the browser on its results. */
  async find(query) {
    this.search = { query };
    delete this.lists.search;
    this.focus.search = 0;
    if (!this.active) this.open({ tab: 'search' });
    else {
      this.tab = 'search';
      this.onTabs = false;
      this.#load('search');
      this.emit('change');
    }
  }

  /** Remote keys while it shows; true if used. */
  key(k) {
    if (!this.active || this.playback.source) return false;
    if (!this.youtube.state.loggedIn && this.tab !== 'search') return this.#loginKey(k);
    const { items, error } = this.list();
    const n = items.length;
    const before = JSON.stringify([this.tab, this.onTabs, this.focus[this.tab]]);
    if (k === 'back' || k === 'stop') {
      if (this.onTabs || !n) {
        this.sounds.play('close');
        this.close();
      } else {
        this.onTabs = true;
        this.sounds.play('move');
        this.emit('change');
      }
      return true;
    }
    if (this.onTabs) {
      const tabs = this.tabs;
      const at = tabs.indexOf(this.tab);
      if (k === 'left' && at > 0) this.#switch(tabs[at - 1]);
      else if (k === 'right' && at < tabs.length - 1) this.#switch(tabs[at + 1]);
      else if ((k === 'down' || k === 'ok') && n) this.onTabs = false;
      else if (k === 'ok' && error) this.#load(this.tab, { fresh: true });
      else if (!['left', 'right', 'up', 'down', 'ok'].includes(k)) return false;
    } else {
      const focus = this.focus[this.tab] ?? 0;
      switch (k) {
        case 'left': if (focus % COLS > 0) this.focus[this.tab] = focus - 1; break;
        case 'right': if (focus % COLS < COLS - 1 && focus < n - 1) this.focus[this.tab] = focus + 1; break;
        case 'up':
          if (focus >= COLS) this.focus[this.tab] = focus - COLS;
          else this.onTabs = true;
          break;
        case 'down':
          if (focus + COLS < n) this.focus[this.tab] = focus + COLS;
          else if (Math.floor(focus / COLS) < Math.floor((n - 1) / COLS)) this.focus[this.tab] = n - 1;
          break;
        case 'ok':
        case 'playpause':
          if (error) this.#load(this.tab, { fresh: true });
          else if (n) this.play(items[focus]);
          return true;
        default: return false;
      }
    }
    if (JSON.stringify([this.tab, this.onTabs, this.focus[this.tab]]) !== before) {
      this.sounds.play('move');
      this.emit('change');
    }
    return true;
  }

  /** Plays a video; one from Weiterschauen starts where it was left. */
  play(item) {
    this.sounds.play('select');
    let start = 0;
    if (item.progress > 0.03 && item.progress < 0.95 && item.duration) {
      const secs = item.duration.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
      start = Math.floor(secs * item.progress);
    }
    this.playback.play(`https://www.youtube.com/watch?v=${item.id}`, { owner: 'web', start })
      .catch((e) => this.log.warn(`YouTube browser: ${e.message}`));
  }

  #switch(tab) {
    this.tab = tab;
    this.#load(tab);
  }

  #loginKey(k) {
    if (k === 'back' || k === 'stop') {
      this.sounds.play('close');
      this.close();
    } else if (k === 'ok' && !this.youtube.state.pending) {
      this.#login();
    }
    return true;
  }

  #login() {
    this.youtube.login().catch((e) => this.log.warn('YouTube login failed:', e.message));
  }

  /** Fetches a tab's list unless it's fresh; the screen shows it loading meanwhile. */
  #load(tab, { fresh = false } = {}) {
    const cur = this.lists[tab];
    if (cur?.loading) return;
    const ttl = tab === 'history' ? HISTORY_TTL_MS : 5 * 60 * 1000;
    if (!fresh && cur && !cur.error && Date.now() - cur.at < ttl) return;
    this.lists[tab] = { items: cur?.items ?? [], loading: true, error: false, at: cur?.at ?? 0 };
    this.emit('change');
    const request = tab === 'search'
      ? this.youtube.search(this.search.query)
      : this.youtube.feed(tab, { fresh: fresh || tab === 'history' });
    request.then((items) => {
      this.lists[tab] = { items, loading: false, error: false, at: Date.now() };
      const focus = this.focus[tab] ?? 0;
      this.focus[tab] = Math.min(focus, Math.max(0, items.length - 1));
    }).catch((e) => {
      this.log.warn(`YouTube ${tab} failed: ${e.message}`);
      this.lists[tab] = { items: cur?.items ?? [], loading: false, error: e.code !== 'loggedOut', at: 0 };
    }).finally(() => this.emit('change'));
  }
}
