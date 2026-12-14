// Sunrise and sunset for a place, computed locally (the usual approximation of
// the sun's position, as in suncalc; a minute or two off at most).

const rad = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const J0 = 0.0009;
const TILT = rad * 23.4397;
const HORIZON = rad * -0.833; // the sun's upper edge, with refraction

const toDays = (date) => date.getTime() / DAY_MS - 0.5 + J1970 - J2000;
const fromJulian = (j) => new Date((j + 0.5 - J1970) * DAY_MS);

/** { rise, set } as Dates for the day of `date` at lat/lon; null for polar day or night. */
export function sunTimes(date, lat, lon) {
  const lw = rad * -lon;
  const phi = rad * lat;
  const n = Math.round(toDays(date) - J0 - lw / (2 * Math.PI));
  const ds = J0 + lw / (2 * Math.PI) + n;
  const M = rad * (357.5291 + 0.98560028 * ds);
  const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + rad * 102.9372 + Math.PI;
  const noon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const dec = Math.asin(Math.sin(TILT) * Math.sin(L));
  const cosW = (Math.sin(HORIZON) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (Math.abs(cosW) > 1) return null;
  const a = J0 + (Math.acos(cosW) + lw) / (2 * Math.PI) + n;
  const set = J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  return { rise: fromJulian(noon - (set - noon)), set: fromJulian(set) };
}

/** Whether the sun is down at `date`. */
export function isDark(date, lat, lon) {
  const t = sunTimes(date, lat, lon);
  if (!t) return Math.abs(lat) > 0 && (date.getMonth() + 3) % 12 < 6 === lat > 0; // polar: winter (Oct-Mar in the north) = dark
  return date < t.rise || date >= t.set;
}
