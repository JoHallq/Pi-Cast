import { EventEmitter } from 'node:events';
import YouTubeCastReceiver, { RESET_PLAYER_ON_DISCONNECT_POLICIES } from 'yt-cast-receiver';
import Innertube from 'youtubei.js'; // yt-cast-receiver's own copy (only user)
import CastPlayer from './castPlayer.js';

// yt-cast-receiver creates a fresh Innertube session whenever a phone connects
// after a disconnect, and by default that downloads and parses YouTube's ~4 MB
// player script, which takes ~25 s on the Pi and delays every cast. The
// receiver only uses Innertube for /next and /player requests (titles, autoplay,
// watch history), never for deciphering streams (yt-dlp does that), so skip it.
const createInnertube = Innertube.create.bind(Innertube);
Innertube.create = (config = {}) => createInnertube({ retrieve_player: false, ...config });

const RETRY_MIN = 15_000;
const RETRY_MAX = 10 * 60_000;
const RETRY_MAX_OFFLINE = 60_000; // when YouTube can't be reached at all: be back soon after the network is

/** Whether YouTube couldn't be reached at all (no network, no DNS), not that it answered with an error. */
function isNetworkError(e) {
  for (let c = e; c; c = c.cause) {
    if (c.name === 'ConnectionError' || c.message === 'fetch failed') return true;
  }
  return false;
}

/**
 * Owns the YouTube cast receiver. The device name is fixed when the receiver
 * is created, so renaming means stopping it and starting a new one.
 *
 * YouTube's lounge API changes without notice (Dec 2026: the screen id secret),
 * so a receiver that can't start or dies is retried here with backoff, and
 * never takes the rest of Pi-Cast (web app, HomeKit, lights) down with it.
 *
 * Events: 'senderConnect' (name), 'senderDisconnect' (name), 'pairingCode' (code), 'change'
 */
export default class Cast extends EventEmitter {
  constructor({ playback, mpv, log, dataStore, dialPort, logLevel }) {
    super();
    Object.assign(this, { playback, mpv, log, dataStore, dialPort, logLevel });
    this.receiver = null;
    this.player = null;
    this.pairing = null;
    this.pairingCode = null;
    this.name = null;
    this.retryDelay = RETRY_MIN;
    this.retryTimer = null;
    this.generation = 0; // bumped by stop(), so a start that's still running knows it's stale
  }

  /** Starts the receiver. Never throws: failures are logged and retried with backoff. */
  async start(name) {
    this.name = name;
    const generation = this.generation;
    try {
      await this.#start(name, generation);
      this.retryDelay = RETRY_MIN;
    } catch (e) {
      if (generation !== this.generation) return;
      const delay = this.#scheduleRetry(e);
      this.log.error(`cast receiver failed to start: ${e.message}; retrying in ${delay / 1000} s`);
    }
  }

  /** Schedules the next start; returns its delay. */
  #scheduleRetry(error) {
    clearTimeout(this.retryTimer);
    const max = isNetworkError(error) ? RETRY_MAX_OFFLINE : RETRY_MAX;
    const delay = Math.min(this.retryDelay, max);
    this.retryDelay = Math.min(delay * 2, max);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start(this.name);
    }, delay);
    this.retryTimer.unref();
    return delay;
  }

  async #start(name, generation) {
    const player = new CastPlayer(this.playback, this.mpv, this.log);
    const receiver = new YouTubeCastReceiver(player, {
      device: { name, screenName: name, brand: 'pi-cast', model: 'Raspberry Pi' },
      dial: { port: this.dialPort },
      dataStore: this.dataStore,
      logLevel: this.logLevel,
    });
    // A phone that locks or backgrounds the YouTube app (e.g. after pausing)
    // drops off "implicitly"; keep the video then, like a real TV does, and
    // only stop when the phone disconnects on purpose.
    receiver.setResetPlayerOnDisconnectPolicy(RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED);
    receiver.on('senderConnect', (s) => {
      this.log.info(`cast: ${s.name} connected`);
      this.emit('senderConnect', s.name);
      this.emit('change');
    });
    receiver.on('senderDisconnect', (s) => {
      this.log.info(`cast: ${s.name} disconnected`);
      this.emit('senderDisconnect', s.name);
      this.emit('change');
    });
    receiver.on('error', (e) => this.log.error('cast receiver error:', e.message));
    receiver.on('terminate', (e) => {
      // The library has already stopped the receiver; drop it and start a fresh one.
      if (this.receiver !== receiver) return;
      this.#drop();
      this.emit('change');
      const delay = this.#scheduleRetry(e);
      this.log.error(`cast receiver terminated: ${e.message}; restarting in ${delay / 1000} s`);
    });

    // "Link with TV code" pairing, shown on the idle screen and in the web app.
    const pairing = receiver.getPairingCodeRequestService();
    pairing.on('response', (code) => {
      this.pairingCode = code.replace(/(\d{3})(?=\d)/g, '$1 ');
      this.emit('pairingCode', this.pairingCode);
      this.emit('change');
    });
    pairing.on('error', (e) => this.log.warn('pairing code request failed:', e.message));

    try {
      await receiver.start();
    } catch (e) {
      player.dispose();
      throw e;
    }
    if (generation !== this.generation) {
      // stop() or a rename came in while YouTube was answering.
      player.dispose();
      await receiver.stop().catch(() => {});
      return;
    }
    pairing.start();
    Object.assign(this, { receiver, player, pairing });
    this.log.info(`cast receiver "${name}" started`);
  }

  /** Forgets the current receiver; returns it so the caller can stop it. */
  #drop() {
    const { receiver, player, pairing } = this;
    this.receiver = this.player = this.pairing = null;
    this.pairingCode = null;
    pairing?.stop();
    player?.dispose();
    return receiver;
  }

  async stop() {
    this.generation++;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const receiver = this.#drop();
    await receiver?.stop().catch((e) => this.log.warn('cast receiver stop:', e.message));
  }

  async restart(name) {
    // A rename while casting would orphan the session; let the phone reconnect.
    if (this.playback.owner === 'cast') await this.playback.stop().catch(() => {});
    await this.stop();
    this.pairingCode = null;
    this.emit('change');
    await this.start(name);
  }

  senders() {
    return this.receiver?.getConnectedSenders().map((s) => s.name) ?? [];
  }
}
