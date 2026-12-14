import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { run } from '../render.js';

const DIR = path.join(DATA_DIR, 'thumbs', 'yt');
const KEEP_JPG = 200;
const KEEP_ROWS = 24;
const TIMEOUT_MS = 8000;
const PLACEHOLDER = '0x2A3140';
const inflight = new Map();

/**
 * Thumbnails for the YouTube browser: one bitmap per grid row, so a row costs
 * one overlay-add (mpv stalls ~30 ms per bitmap, DESIGN §4.6) and moving the
 * focus costs none. The JPEGs (mqdefault, 320×180, no letterbox) are cached by
 * video, the rows by their videos, size and accent.
 *
 * `items` = [{ id, progress }] (up to `cols`); resolves to the path of a raw,
 * premultiplied BGRA file of `width` × `h`: each thumbnail `w` × `h` with
 * rounded corners (`r`), `gap` px apart, transparent between, and the watch
 * progress as a bar in `accent` along its bottom.
 */
export function rowBgra(items, {
  w, h, gap, r, cols, accent,
}) {
  const width = cols * w + (cols - 1) * gap;
  const key = crypto.createHash('sha1')
    .update(JSON.stringify([items.map((i) => [i.id, Math.round((i.progress || 0) * 50)]), w, h, gap, r, cols, accent]))
    .digest('hex').slice(0, 16);
  const file = path.join(DIR, `row-${key}.bgra`);
  if (fs.existsSync(file)) {
    fs.utimesSync(file, new Date(), new Date());
    return Promise.resolve(file);
  }
  if (inflight.has(file)) return inflight.get(file);
  const job = build(items, {
    w, h, gap, r, width, accent, file,
  }).finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}

async function build(items, {
  w, h, gap, r, width, accent, file,
}) {
  fs.mkdirSync(DIR, { recursive: true });
  const jpgs = await Promise.all(items.map((i) => jpg(i.id).catch(() => null)));
  const mask = await maskPng(w, h, r);
  // Each thumbnail gets its alpha from the mask and transparent padding to the
  // next; hstack puts them side by side. (overlay onto a transparent strip
  // garbled bright pixels with the Pi's ffmpeg: no blending here at all.)
  const inputs = ['-i', mask];
  let graph = `[0:v]format=gray,split=${items.length}${items.map((_, i) => `[m${i}]`).join('')}`;
  items.forEach((item, i) => {
    if (jpgs[i]) inputs.push('-i', jpgs[i]);
    else inputs.push('-f', 'lavfi', '-i', `color=c=${PLACEHOLDER}:s=320x180`);
    const bar = item.progress > 0.01
      ? `,drawbox=x=0:y=${h - 8}:w=${Math.max(8, Math.round(w * Math.min(1, item.progress)))}:h=8:color=${accent.replace('#', '0x')}:t=fill`
      : '';
    const last = i === items.length - 1;
    // The last one is padded to the strip's full width (a short row).
    const padW = last ? width - i * (w + gap) : w + gap;
    graph += `;[${i + 1}:v]scale=${w}:${h}:flags=bicubic,format=rgba${bar}[s${i}];[s${i}][m${i}]alphamerge,`
      + `pad=${padW}:${h}:0:0:color=black@0[t${i}]`;
  });
  graph += items.length > 1
    ? `;${items.map((_, i) => `[t${i}]`).join('')}hstack=inputs=${items.length}[row]`
    : ';[t0]null[row]';
  graph += ';[row]premultiply=inplace=1,format=bgra[out]';
  const tmp = `${file}.tmp`;
  await run('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', graph, '-map', '[out]', '-frames:v', '1', '-f', 'rawvideo', tmp]);
  await fs.promises.rename(tmp, file);
  prune('row-', '.bgra', KEEP_ROWS);
  return file;
}

/** The thumbnail JPEG of a video, downloaded once. */
async function jpg(id) {
  if (!/^[\w-]{11}$/.test(id)) throw new Error(`bad video id ${id}`);
  const file = path.join(DIR, `${id}.jpg`);
  if (fs.existsSync(file)) return file;
  const res = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`thumbnail ${id}: HTTP ${res.status}`);
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
  await fs.promises.rename(tmp, file);
  prune('', '.jpg', KEEP_JPG);
  return file;
}

/** A grey mask, white inside a rounded rectangle; painted once per size. */
async function maskPng(w, h, r) {
  const file = path.join(DIR, `mask-${w}x${h}-${r}.png`);
  if (fs.existsSync(file)) return file;
  const d = `hypot(max(0,abs(X-(W-1)/2)-(W/2-${r})),max(0,abs(Y-(H-1)/2)-(H/2-${r})))`;
  const tmp = `${file}.tmp.png`;
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}`,
    '-vf', `format=gray,geq=lum='255*clip(${r}+0.5-${d},0,1)'`, '-frames:v', '1', tmp]);
  await fs.promises.rename(tmp, file);
  return file;
}

let pruning = false;
function prune(prefix, ext, keep) {
  if (pruning) return;
  pruning = true;
  try {
    const files = fs.readdirSync(DIR)
      .filter((f) => f.startsWith(prefix) && f.endsWith(ext) && (prefix || !f.startsWith('row-')))
      .map((f) => ({ f, t: fs.statSync(path.join(DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(keep)) fs.rmSync(path.join(DIR, f), { force: true });
  } finally {
    pruning = false;
  }
}
