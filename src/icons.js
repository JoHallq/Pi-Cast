import { svgToPng } from './render.js';

/**
 * Home Screen icon: "pi" in Roboto on the accent color.
 * Full-bleed square; the phone rounds the corners itself.
 */
export function iconSvg(theme, size = 180) {
  const font = Math.round(size * 0.37);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" fill="${theme.accent}"/>
  <text x="50%" y="${Math.round(size * 0.6)}" text-anchor="middle" font-family="Roboto" font-weight="700"
    font-size="${font}" fill="#0A0C10">pi</text>
</svg>`;
}

export function iconPng(theme, size) {
  return svgToPng(iconSvg(theme, size), { width: size, height: size });
}
