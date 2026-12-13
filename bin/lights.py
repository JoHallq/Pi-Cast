"""A long-running worker for Pi-Cast's smart lights (Tuya / LSC Smart Connect).

Holds one persistent local connection per device (a thread each, the only
one that talks to it), runs fades itself, and reports every state change.
See docs/SMART-HOME.md §2.1 for what the LSC bulbs do and why fades work
the way they do here.

One JSON message per line on stdin:
  {"cmd": "devices", "devices": [{"id", "key", "ip", "version", "kind": "bulb"|"plug", "dps": {...}}]}
      The devices to hold (replaces the list). `dps` maps names to datapoints:
      bulb: switch, mode, bright, temp, colour, control, dnd; plug: switch, power,
      current, voltage, energy (and "scales": {name: decimals}).
  {"cmd": "set", "id", "target": {...}, "fade": seconds}
      Bulb target, any of: on, mode ("white"|"colour"), bright (10-1000),
      temp (0-1000, warm to cold), h (0-360), s (0-1000), v (10-1000).
      Plug target: on. A new command cancels a fade still running.
  {"cmd": "refresh"}  Asks every device for its state.
One JSON message per line on stdout:
  {"ready": true}
  {"event": "state", "id", "online", "state": {...}}  (same names as a target;
      plugs also power (W), current (mA), voltage (V), energy (kWh))
  {"event": "ip", "id", "ip"}  A device turned up at a new address.
"""
import json
import logging
import queue
import select
import sys
import threading
import time

import tinytuya

log = logging.getLogger('lights.py')
out_lock = threading.Lock()
# Finding a moved device listens on the UDP broadcast ports: one at a time.
discover_lock = threading.Lock()

# Fade steps (§2.1): each step gets the bulb's own ~0.8 s smoothing. Long fades
# look smooth at 10 steps a second; short ones only with 3 (many big steps
# looked blocky); under a second the bulb's own fade is the fade.
STEP_LONG = 0.1
STEP_SHORT = 1 / 3
SHORT_FADE = 5
OWN_FADE = 1
# After a fade the target is stored too (control_data doesn't store it), once
# the bulb has settled, so storing it can't show as a jump.
SETTLE = 1.0
CURVE = 2.2           # brightness steps follow the eye: fine when dim
MIN = 10              # the bulbs' lowest brightness (1 %)
CONNECT_TIMEOUT = 3
HEARTBEAT = 5         # keeps the connection open, and notices a bulb that lost power
                      # at the wall switch within seconds (its connection is gone)
SILENT_LIMIT = 15     # no answer for this long: check, else reconnect
PLUG_POLL = 30        # plugs report power only when asked
ECHO_IGNORE = 1.5     # a device's reports trail our commands by one (§2.1)
DISCOVER_AFTER = 60   # offline this long: look for it at a new address
DISCOVER_EVERY = 300


def emit(msg):
    with out_lock:
        sys.stdout.write(json.dumps(msg) + '\n')
        sys.stdout.flush()


def to_curve(b):
    return ((max(b, MIN) - MIN) / (1000 - MIN)) ** (1 / CURVE)


def from_curve(x):
    return MIN + round((1000 - MIN) * max(0.0, min(1.0, x)) ** CURVE)


def lerp(a, b, t):
    return a + (b - a) * t


def lerp_hue(a, b, t):
    d = ((b - a + 540) % 360) - 180  # the short way round
    return round(a + d * t) % 360


class Device(threading.Thread):
    def __init__(self, conf):
        super().__init__(daemon=True, name=conf['id'])
        self.conf = conf
        self.id = conf['id']
        self.kind = conf['kind']
        self.dps = conf['dps']
        self.commands = queue.Queue()
        self.stopped = False
        self.dev = None
        self.online = None
        self.state = {}
        self.sent_at = {}       # dp -> (time, value) of our last command
        self.last_rx = 0
        self.last_beat = 0
        self.last_poll = 0
        self.offline_since = None
        self.last_discover = 0

    # --- connection ---

    def connect(self):
        cls = tinytuya.BulbDevice if self.kind == 'bulb' else tinytuya.OutletDevice
        dev = cls(self.id, self.conf['ip'], self.conf['key'], version=float(self.conf['version']))
        dev.set_socketPersistent(True)
        dev.set_socketTimeout(CONNECT_TIMEOUT)
        dev.set_socketRetryLimit(1)
        dev.set_sendWait(None)
        data = dev.status()
        if not isinstance(data, dict) or 'dps' not in data:
            dev.close()
            return False
        self.dev = dev
        self.last_rx = self.last_beat = self.last_poll = time.time()
        self.offline_since = None
        self.online = True
        self.take(data['dps'], force=True)
        self.report()
        # "Do not disturb" keeps a bulb off when its power comes back; off, the wall
        # switch (off and on) turns it on even after pi-cast turned it off (§5).
        dnd = self.dps.get('dnd')
        if self.kind == 'bulb' and dnd and data['dps'].get(dnd) is True:
            self.send({dnd: False})
            log.info('%s: do not disturb switched off', self.id)
        log.info('%s connected at %s', self.id, self.conf['ip'])
        return True

    def disconnect(self, why):
        log.info('%s disconnected: %s', self.id, why)
        if self.dev:
            self.dev.close()
        self.dev = None
        self.set_online(False)

    def set_online(self, online):
        if online == self.online:
            return
        self.online = online
        if not online:
            self.offline_since = self.offline_since or time.time()
        self.report()

    def discover(self):
        self.last_discover = time.time()
        with discover_lock:
            found = tinytuya.find_device(dev_id=self.id)
        ip = found.get('ip')
        if ip and ip != self.conf['ip']:
            log.info('%s moved from %s to %s', self.id, self.conf['ip'], ip)
            self.conf['ip'] = ip
            emit({'event': 'ip', 'id': self.id, 'ip': ip})

    # --- state ---

    def take(self, dps, force=False):
        """Reported datapoints into self.state. A report of an older value right after
        our own command is the device trailing behind, not a change."""
        now = time.time()
        changed = False
        for dp, value in dps.items():
            sent = self.sent_at.get(dp)
            if not force and sent and now - sent[0] < ECHO_IGNORE and value != sent[1]:
                continue
            changed |= self.parse(dp, value)
        if changed:
            self.report()

    def parse(self, dp, value):
        before = dict(self.state)
        d = self.dps
        s = self.state
        if dp == d.get('switch'):
            s['on'] = bool(value)
        elif self.kind == 'bulb':
            if dp == d.get('mode'):
                s['mode'] = value
            elif dp == d.get('bright'):
                s['bright'] = int(value)
            elif dp == d.get('temp'):
                s['temp'] = int(value)
            elif dp == d.get('colour') and isinstance(value, str) and len(value) == 12:
                s['h'], s['s'], s['v'] = (int(value[i:i + 4], 16) for i in (0, 4, 8))
        else:
            scales = d.get('scales', {})
            for name in ('power', 'current', 'voltage', 'energy'):
                if dp == d.get(name):
                    s[name] = value / 10 ** scales.get(name, 0)
        return s != before

    def report(self):
        emit({'event': 'state', 'id': self.id, 'online': bool(self.online), 'state': self.state})

    # --- sending ---

    def send(self, values):
        """Sends without waiting for the answer: waiting stalled for half a minute
        during fast fades. The answer arrives as a report like any other."""
        now = time.time()
        for dp, v in values.items():
            self.sent_at[dp] = (now, v)
        r = self.dev.set_multiple_values(values, nowait=True)
        if isinstance(r, dict) and 'Err' in r:
            raise ConnectionError(r.get('Error', 'send failed'))

    def send_live(self, look):
        """One fade step over control_data in gradient mode: changes the light
        without touching the stored values (§2.1)."""
        if look['mode'] == 'colour':
            h, s, v, b, t = look['h'], look['s'], look['v'], 0, 0
        else:
            h, s, v, b, t = 0, 0, 0, look['bright'], look['temp']
        r = self.dev.set_value(self.dps['control'], f'1{h:04x}{s:04x}{v:04x}{b:04x}{t:04x}', nowait=True)
        if isinstance(r, dict) and 'Err' in r:
            raise ConnectionError(r.get('Error', 'send failed'))

    def stored(self, look, with_switch=True):
        """The datapoints that make `look` the bulb's stored state."""
        d = self.dps
        out = {d['switch']: look['on']} if with_switch else {}
        out[d['mode']] = look['mode']
        if look['mode'] == 'colour':
            out[d['colour']] = f"{look['h']:04x}{look['s']:04x}{look['v']:04x}"
        else:
            out[d['bright']] = look['bright']
            out[d['temp']] = look['temp']
        return out

    def apply(self, look):
        self.send(self.stored(look))
        self.state.update(look)
        self.report()

    def look(self):
        s = self.state
        return {'on': s.get('on', False), 'mode': s.get('mode', 'white') if s.get('mode') in ('white', 'colour') else 'white',
                'bright': s.get('bright', 1000), 'temp': s.get('temp', 0),
                'h': s.get('h', 0), 's': s.get('s', 1000), 'v': s.get('v', 1000)}

    def run_command(self, target, fade):
        if self.kind == 'plug':
            if 'on' in target:
                self.send({self.dps['switch']: bool(target['on'])})
                self.state['on'] = bool(target['on'])
                self.report()
            return None
        cur = self.look()
        new = {**cur, **{k: v for k, v in target.items() if k in cur}}
        new['bright'] = max(MIN, min(1000, int(new['bright'])))
        new['v'] = max(MIN, min(1000, int(new['v'])))
        if fade < OWN_FADE or 'control' not in self.dps or (not cur['on'] and not new['on']):
            self.apply(new)
            return None
        dim = lambda l: {**l, 'bright': MIN, 'v': MIN}
        if cur['on'] and not new['on']:
            # Down to the lowest, then off; the stored brightness stays for next time.
            return self.fade(cur, dim(cur), fade, then={self.dps['switch']: False}, final={**cur, 'on': False})
        if not cur['on']:
            # On at the lowest (stored, so it doesn't flash at the old level), then up.
            self.apply(dim(new))
            return self.fade(dim(new), new, fade)
        if cur['mode'] != new['mode']:
            # White and colour don't blend: through the lowest in between.
            nxt = self.fade(cur, dim(cur), fade / 2, final=dim(cur))
            if nxt:
                return nxt
            self.apply(dim(new))
            return self.fade(dim(new), new, fade / 2)
        return self.fade(cur, new, fade)

    def fade(self, a, b, seconds, then=None, final=None):
        """Fades the light from look `a` to look `b`. Returns a command that
        arrived meanwhile (the fade stops there), else None."""
        step = STEP_SHORT if seconds < SHORT_FADE else STEP_LONG
        steps = max(1, round(seconds / step))
        xa, xb = to_curve(a['bright']), to_curve(b['bright'])
        va, vb = to_curve(a['v']), to_curve(b['v'])
        look = dict(a)
        for i in range(1, steps + 1):
            t = i / steps
            look = {**b, 'bright': from_curve(lerp(xa, xb, t)), 'temp': round(lerp(a['temp'], b['temp'], t)),
                    'h': lerp_hue(a['h'], b['h'], t), 's': round(lerp(a['s'], b['s'], t)), 'v': from_curve(lerp(va, vb, t))}
            self.send_live(look)
            try:
                cmd = self.commands.get(timeout=step)
            except queue.Empty:
                continue
            # Interrupted: keep the light where it is, stored, so the next command starts there.
            self.apply({**look, 'on': True})
            return cmd
        if then:
            # Wait out the bulb's own smoothing of the last step first: switched off
            # during it, the bulb stays lit at the last step's look (dim red at the end
            # of an AUTO fade) while it reports off (tested 2026-12-13).
            try:
                cmd = self.commands.get(timeout=SETTLE)
            except queue.Empty:
                cmd = None
            if cmd:
                self.apply({**look, 'on': True})
                return cmd
            self.send(then)
        if final:
            self.state.update(final)
            self.report()
            return None
        try:
            cmd = self.commands.get(timeout=SETTLE)
        except queue.Empty:
            cmd = None
        self.store(b)
        return cmd

    def store(self, look):
        """Stores `look` after a fade: only the datapoints that differ from what's
        stored, as the light already shows it."""
        want = self.stored(look)
        have = self.stored(self.look())
        diff = {dp: v for dp, v in want.items() if have.get(dp) != v}
        if diff:
            self.send(diff)
        self.state.update(look)
        self.report()

    # --- the thread ---

    def run(self):
        backoff = 2
        while not self.stopped:
            if not self.dev:
                try:
                    ok = self.connect()
                except Exception as e:  # noqa: BLE001  tinytuya raises all sorts on a bad network
                    log.debug('%s connect failed: %s', self.id, e)
                    ok = False
                if not ok:
                    self.set_online(False)
                    self.drain()
                    if (time.time() - self.offline_since > DISCOVER_AFTER
                            and time.time() - self.last_discover > DISCOVER_EVERY):
                        self.discover()
                    self.sleep(backoff)
                    backoff = min(backoff * 2, 30)
                    continue
                backoff = 2
            try:
                self.tick()
            except Exception as e:  # noqa: BLE001
                self.disconnect(str(e))
        if self.dev:
            self.dev.close()

    def drain(self):
        """Commands for an offline device are dropped: pi-cast shows it offline."""
        while True:
            try:
                self.commands.get_nowait()
            except queue.Empty:
                return

    def sleep(self, seconds):
        end = time.time() + seconds
        while not self.stopped and time.time() < end:
            time.sleep(0.2)

    def tick(self):
        try:
            cmd = self.commands.get(timeout=0.1)
        except queue.Empty:
            cmd = None
        while cmd:
            if cmd.get('cmd') == 'refresh':
                self.dev.status(nowait=True)
                cmd = None
            else:
                cmd = self.run_command(cmd.get('target', {}), float(cmd.get('fade') or 0))
        sock = self.dev.socket
        if sock and select.select([sock], [], [], 0)[0]:
            data = self.dev.receive()
            self.last_rx = time.time()  # heartbeat answers come back empty
            if isinstance(data, dict):
                if 'Err' in data:
                    raise ConnectionError(data.get('Error', 'receive failed'))
                if 'dps' in data:
                    self.take(data['dps'])
        now = time.time()
        if self.kind == 'plug' and now - self.last_poll > PLUG_POLL:
            self.last_poll = now
            self.dev.status(nowait=True)
        elif now - self.last_beat > HEARTBEAT:
            self.last_beat = now
            self.dev.heartbeat(nowait=True)
        if now - self.last_rx > SILENT_LIMIT:
            data = self.dev.status()
            if not isinstance(data, dict) or 'dps' not in data:
                raise ConnectionError('no answer')
            self.last_rx = now
            self.take(data['dps'], force=True)


devices = {}


def configure(confs):
    wanted = {c['id']: c for c in confs}
    for dev_id in list(devices):
        if dev_id not in wanted or wanted[dev_id] != devices[dev_id].conf:
            devices.pop(dev_id).stopped = True
    for dev_id, conf in wanted.items():
        if dev_id not in devices:
            devices[dev_id] = Device(dict(conf))
            devices[dev_id].start()


def main():
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format='%(name)s: %(message)s')
    emit({'ready': True})
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        cmd = msg.get('cmd')
        if cmd == 'devices':
            configure(msg.get('devices', []))
        elif cmd == 'set' and msg.get('id') in devices:
            devices[msg['id']].commands.put(msg)
        elif cmd == 'refresh':
            for d in devices.values():
                d.commands.put({'cmd': 'refresh'})


if __name__ == '__main__':
    main()
