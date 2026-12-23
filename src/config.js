import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Runtime state: settings, recent list, receiver session, generated images.
export const DATA_DIR = process.env.PICAST_DATA || path.join(ROOT, 'data');

// Prefer tools from the project venv (created by deploy/install.sh), fall back to PATH.
function venvBin(name) {
  const p = path.join(ROOT, '.venv', 'bin', name);
  return fs.existsSync(p) ? p : name;
}

// HDMI sound card: the Pi 3 has one port ('vc4hdmi'); the Pi 4 has two,
// 'vc4hdmi0' is the one next to the power socket and 'vc4hdmi1' the other.
const hdmiCard = !fs.existsSync('/proc/asound/vc4hdmi') && fs.existsSync('/proc/asound/vc4hdmi0') ? 'vc4hdmi0' : 'vc4hdmi';

const defaults = {
  // Name shown in the YouTube app's cast menu until changed in settings.
  deviceName: 'pi-cast',
  webPort: 8080,
  dialPort: 3000,

  mpvPath: 'mpv',
  mpvSocket: process.platform === 'win32' ? '\\\\.\\pipe\\picast-mpv' : '/tmp/picast-mpv.sock',
  // Hardware decoder for mpv: zero-copy 'v4l2m2m' (see deploy/mpv.conf), with
  // 'v4l2m2m-copy' as the fallback if that can't start.
  mpvHwdec: 'v4l2m2m,v4l2m2m-copy',
  // ALSA device for HDMI audio. The vc4 HDMI driver needs the 'hdmi:' plugin
  // (it only takes IEC958 frames); 'auto' would pick the headphone jack.
  // On a Pi 4 with the TV on the second port: 'alsa/hdmi:CARD=vc4hdmi1,DEV=0'.
  mpvAudioDevice: `alsa/hdmi:CARD=${hdmiCard},DEV=0`,
  mpvExtraArgs: [],
  // Link to another page of the home (e.g. a dashboard), shown as a house
  // button at the top of the web app. null: no button.
  homeUrl: null,

  // YouTube: H.264 (avc1) at 1080p30 max; the Pi 3 can't hardware-decode VP9/AV1.
  // Live streams have separate video and audio only, with the audio's codec
  // unknown, hence the last choice.
  ytdlFormat: 'bestvideo[vcodec^=avc1][height<=?1080][fps<=?30]+bestaudio[acodec^=mp4a]/best[vcodec^=avc1][height<=?1080]/best[height<=?720]'
    + '/bestvideo[vcodec^=avc1][height<=?1080][fps<=?30]+bestaudio',
  // bin/yt-dlp runs the venv's yt-dlp with its player cache on (much faster on a Pi 3).
  ytdlPath: fs.existsSync(path.join(ROOT, '.venv', 'bin', 'python')) ? path.join(ROOT, 'bin', 'yt-dlp') : 'yt-dlp',
  streamlinkPath: venvBin('streamlink'),

  logLevel: 'info',
};

export function loadConfig() {
  const file = process.env.PICAST_CONFIG || path.join(ROOT, 'config.json');
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return { ...defaults, ...user };
}
