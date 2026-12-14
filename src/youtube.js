import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import Innertube, { Log } from 'youtubei.js';
import { DATA_DIR } from './config.js';

const DIR = path.join(DATA_DIR, 'youtube');
const CREDENTIALS = path.join(DIR, 'credentials.json');
const FEED_TTL_MS = 5 * 60 * 1000;
const MIN_HOME = 24;
const FEEDS = { home: 'FEwhat_to_watch', subs: 'FEsubscriptions', history: 'FEhistory' };

/**
 * YouTube with the user's Google account, for the browser on the TV
 * (docs/YOUTUBE-BROWSER.md). Signs in with the OAuth2 "TV" device flow
 * (a code entered at google.com/device). Those tokens only work with
 * YouTube's TV client (TVHTML5): the WEB client answers every request with
 * HTTP 400. So every request goes out as the TV client, and the responses
 * (tileRenderer lists) are read here, since youtubei.js has no parser for them.
 * Playback doesn't need any of this: yt-dlp plays the video without a login.
 *
 * state: { loggedIn, pending: { code, url, expiresAt } | null, error }
 * Items: { id, title, channel, published, views, duration, live, progress, thumb }
 *
 * Events: 'change' (state)
 */
export default class YouTube extends EventEmitter {
  constructor({ settings, log }) {
    super();
    Object.assign(this, { settings, log });
    this.yt = null;
    this.ready = null;
    this.cache = new Map(); // feed -> { at, items }
    this.state = { loggedIn: false, pending: null, error: null };
    Log.setLevel(Log.Level.NONE); // its parser warnings are noise for us
  }

  /** Signs in with the saved tokens, if there are any. */
  start() {
    const creds = this.#readCredentials();
    if (!creds) return;
    this.ready = this.#session(creds)
      .then(() => {
        this.log.info('YouTube: signed in');
        this.#set({ loggedIn: true, error: null });
      })
      .catch((e) => {
        this.log.warn('YouTube: signing in with the saved tokens failed:', e.message);
        this.yt = null;
        this.#set({ loggedIn: false, error: 'expired' });
      });
  }

  /** Starts the device login; the code shows up in `state.pending`. */
  async login() {
    if (this.state.pending && this.state.pending.expiresAt > Date.now()) return this.state;
    const yt = await this.#create();
    yt.session.once('auth-pending', (d) => {
      this.log.info('YouTube: waiting for the code at', d.verification_url);
      this.#set({ pending: { code: d.user_code, url: d.verification_url, expiresAt: Date.now() + d.expires_in * 1000 }, error: null });
    });
    this.#watchTokens(yt);
    const done = yt.session.signIn().then(() => {
      this.yt = yt;
      this.ready = Promise.resolve();
      this.cache.clear();
      this.log.info('YouTube: signed in');
      this.#set({ loggedIn: true, pending: null, error: null });
    }).catch((e) => {
      this.log.warn('YouTube login failed:', e.message);
      this.#set({ pending: null, error: 'loginFailed' });
    });
    // Answer once the code is there (or the login failed before that).
    await Promise.race([done, new Promise((r) => { yt.session.once('auth-pending', r); })]);
    return this.state;
  }

  /** Signs out: revokes the tokens and deletes them. */
  async logout() {
    const { yt } = this;
    this.yt = null;
    this.ready = null;
    this.cache.clear();
    fs.rmSync(CREDENTIALS, { force: true });
    this.#set({ loggedIn: false, pending: null, error: null });
    if (yt?.session.logged_in) await yt.session.signOut().catch((e) => this.log.warn('YouTube: revoking failed:', e.message));
  }

  /** A feed ('home', 'subs', 'history') as items, cached for 5 min. */
  async feed(name, { fresh = false } = {}) {
    const hit = this.cache.get(name);
    if (!fresh && hit && Date.now() - hit.at < FEED_TTL_MS) return hit.items;
    const data = await this.#request('/browse', { browseId: FEEDS[name] });
    let root = data.contents;
    // The subscriptions page has a tab per channel; the first one ("Alle") holds the feed.
    const tabs = root?.tvBrowseRenderer?.content?.tvSecondaryNavRenderer?.sections?.[0]?.tvSecondaryNavSectionRenderer?.tabs;
    if (tabs) root = tabs[0]?.tabRenderer?.content;
    let items = tilesIn(root);
    // The home feed's first page has only three shelves (about 8 videos after the ads).
    let next = sectionContinuation(data);
    for (let page = 0; name === 'home' && next && items.length < MIN_HOME && page < 3; page++) {
      const more = await this.#request('/browse', { continuation: next });
      const ids = new Set(items.map((i) => i.id));
      items.push(...tilesIn(more.continuationContents ?? more).filter((i) => !ids.has(i.id)));
      next = sectionContinuation(more);
    }
    this.cache.set(name, { at: Date.now(), items });
    return items;
  }

  /** Videos for a search. */
  async search(query) {
    const data = await this.#request('/search', { query });
    return tilesIn(data.contents);
  }

  async #request(endpoint, payload) {
    await this.ready;
    if (!this.yt) {
      // Search works without an account; the feeds don't.
      if (endpoint !== '/search') throw Object.assign(new Error('not signed in'), { code: 'loggedOut' });
      this.anon ??= this.#create();
      const anon = await this.anon;
      return (await anon.actions.execute(endpoint, { ...payload, client: 'TV', parse: false })).data;
    }
    try {
      return (await this.yt.actions.execute(endpoint, { ...payload, client: 'TV', parse: false })).data;
    } catch (e) {
      // A refresh token that was revoked (or a login that's gone stale).
      if (/invalid_grant|401|403/.test(`${e.message} ${JSON.stringify(e.info ?? '')}`)) {
        this.log.warn('YouTube: the login no longer works:', e.message);
        this.yt = null;
        this.cache.clear();
        this.#set({ loggedIn: false, error: 'expired' });
        throw Object.assign(new Error('signed out'), { code: 'loggedOut' });
      }
      throw e;
    }
  }

  #create() {
    const language = this.settings.get().language === 'en' ? 'en' : 'de';
    return Innertube.create({
      retrieve_player: false, client_type: 'TVHTML5', lang: language, location: 'DE', generate_session_locally: true,
    });
  }

  async #session(creds) {
    const yt = await this.#create();
    this.#watchTokens(yt);
    await yt.session.signIn(creds);
    this.yt = yt;
  }

  /** Saves the tokens whenever they're issued or refreshed (about hourly). */
  #watchTokens(yt) {
    const save = ({ credentials }) => {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(`${CREDENTIALS}.tmp`, JSON.stringify(credentials), { mode: 0o600 });
      fs.renameSync(`${CREDENTIALS}.tmp`, CREDENTIALS);
    };
    yt.session.on('auth', save);
    yt.session.on('update-credentials', save);
  }

  #readCredentials() {
    try {
      return JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
    } catch {
      return null;
    }
  }

  #set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('change', this.state);
  }
}

// --- Reading the TV client's responses ---

/** The token for the next page of a feed's list of shelves, or null. */
function sectionContinuation(data) {
  let found = null;
  (function walk(n) {
    if (found || !n || typeof n !== 'object') return;
    const list = n.sectionListRenderer ?? n.sectionListContinuation;
    if (list) {
      found = list.continuations?.[0]?.nextContinuationData?.continuation ?? null;
      if (found) return;
    }
    for (const v of Object.values(n)) walk(v);
  }(data));
  return found;
}

const textOf = (t) => t?.simpleText ?? t?.runs?.map((r) => r.text).join('') ?? t?.content ?? '';

/**
 * Every video under `node`, in order, without ads, Shorts and duplicates. The
 * feeds use tileRenderer, search the newer lockupViewModel.
 */
export function tilesIn(node) {
  const out = [];
  const seen = new Set();
  (function walk(n, key) {
    if (!n || typeof n !== 'object' || key === 'adSlotRenderer') return;
    if (Array.isArray(n)) {
      n.forEach((x) => walk(x));
      return;
    }
    if (n.tileRenderer || n.lockupViewModel) {
      const item = n.tileRenderer ? tile(n.tileRenderer) : lockup(n.lockupViewModel);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
      return;
    }
    for (const [k, v] of Object.entries(n)) walk(v, k);
  }(node));
  return out;
}

const VIEWS = /aufrufe|views|zuschauer|watching/i;
const AGO = /^vor |ago$|^gestreamt|^streamed|^premiere/i;

/** One tileRenderer as an item, or null if it isn't a plain video. */
export function tile(t) {
  if (t.contentType !== 'TILE_CONTENT_TYPE_VIDEO') return null; // Shorts, playlists, channels
  const id = t.onSelectCommand?.watchEndpoint?.videoId ?? t.contentId;
  const meta = t.metadata?.tileMetadataRenderer;
  const title = textOf(meta?.title);
  if (!id || !title || /#shorts\b/i.test(title)) return null;
  const item = {
    id, title, channel: null, published: null, views: null, duration: null, live: false, progress: 0,
    thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
  };
  for (const line of meta?.lines ?? []) {
    for (const { lineItemRenderer: li } of line.lineRenderer?.items ?? []) {
      if (!li) continue;
      if (li.badge) {
        if (/live/i.test(JSON.stringify(li.badge))) item.live = true;
        continue;
      }
      const s = textOf(li.text).trim();
      if (!s || s === '•') continue;
      if (VIEWS.test(s)) item.views = s;
      else if (AGO.test(s)) item.published = s;
      else item.channel ??= s;
    }
  }
  for (const o of t.header?.tileHeaderRenderer?.thumbnailOverlays ?? []) {
    const time = o.thumbnailOverlayTimeStatusRenderer;
    if (time) {
      if (time.style === 'LIVE') item.live = true;
      else item.duration = textOf(time.text) || null;
    }
    const resume = o.thumbnailOverlayResumePlaybackRenderer;
    if (resume) item.progress = resume.percentDurationWatched / 100;
  }
  return item;
}

/** One lockupViewModel (search results) as an item, or null if it isn't a plain video. */
export function lockup(l) {
  if (l.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null; // Shorts, channels, shows
  const id = l.contentId;
  const meta = l.metadata?.lockupMetadataViewModel;
  const title = textOf(meta?.title);
  if (!id || !title || /#shorts\b/i.test(title)) return null;
  const item = {
    id, title, channel: null, published: null, views: null, duration: null, live: false, progress: 0,
    thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
  };
  for (const row of meta?.metadata?.contentMetadataViewModel?.metadataRows ?? []) {
    for (const part of row.metadataParts ?? []) {
      const s = textOf(part.text).trim();
      if (!s) continue;
      if (VIEWS.test(s)) item.views = s;
      else if (AGO.test(s)) item.published = s;
      else item.channel ??= s;
    }
  }
  for (const o of l.contentImage?.thumbnailViewModel?.overlays ?? []) {
    const bottom = o.thumbnailBottomOverlayViewModel;
    if (!bottom) continue;
    for (const { thumbnailBadgeViewModel: b } of bottom.badges ?? []) {
      if (!b) continue;
      if (/LIVE/.test(b.badgeStyle ?? '') || /^live$/i.test(b.text ?? '')) item.live = true;
      else if (/^\d+(:\d+)+$/.test(b.text ?? '')) item.duration = b.text;
    }
    const start = bottom.progressBar?.thumbnailOverlayProgressBarViewModel?.startPercent;
    if (start) item.progress = start / 100;
  }
  return item;
}
