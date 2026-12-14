import { EventEmitter } from 'node:events';
import { KEY_COLORS } from './shared/theme.js';

// After the four favourites: the places the home screen's arrows lead to.
const PLACES = ['youtube', 'radio', 'games', 'reels'];

/**
 * The quick menu on ⓘ (docs/YOUTUBE-BROWSER.md, design Q2): a bar of tiles
 * at the bottom with the four favourites and YouTube, Radio, game night and
 * Reels. The Apple TV remote in Control Center has no colour keys, so this
 * is its way to the favourites. ◀ ▶ move, OK starts, Back or ⓘ closes.
 * `run(id)`: 'red' | 'green' | 'yellow' | 'blue' | 'youtube' | 'radio' | 'games' | 'reels'.
 *
 * Events: 'change'
 */
export default class QuickMenu extends EventEmitter {
  constructor({ settings, sounds, run }) {
    super();
    Object.assign(this, { settings, sounds, run });
    this.open = false;
    this.focus = 0;
  }

  /** The tiles: { id, color } for a favourite (with `name`, `url` if set), { id } for a place. */
  items() {
    const { shortcuts } = this.settings.get();
    return [
      ...Object.keys(KEY_COLORS).map((color) => ({ id: color, color: KEY_COLORS[color], ...(shortcuts[color] ?? {}) })),
      ...PLACES.map((id) => ({ id })),
    ];
  }

  toggle() {
    this.open = !this.open;
    this.sounds.play(this.open ? 'open' : 'close');
    this.emit('change');
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.emit('change');
  }

  /** Remote keys while it's open; true if used (it takes every key then). */
  key(k) {
    if (k === 'info') {
      this.toggle();
      return true;
    }
    if (!this.open) return false;
    const n = this.items().length;
    const { focus } = this;
    switch (k) {
      case 'left': this.focus = (focus - 1 + n) % n; break;
      case 'right': this.focus = (focus + 1) % n; break;
      case 'ok':
      case 'playpause': {
        const item = this.items()[focus];
        this.open = false;
        this.sounds.play('select');
        this.emit('change');
        this.run(item.id);
        return true;
      }
      case 'back':
      case 'stop':
        this.close();
        this.sounds.play('close');
        return true;
      default: return true; // ▲ ▼ do nothing, but don't reach what's underneath
    }
    if (this.focus !== focus) this.sounds.play('move');
    this.emit('change');
    return true;
  }
}
