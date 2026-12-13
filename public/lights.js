// The lights view (#lights): scenes, and per room each light with on/off,
// AUTO/MANUAL and brightness; plugs with power and the sunset schedule.
// Live state arrives over SSE ('lights', from src/lights.js view()).

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

/**
 * `api(method, path, body)` as in app.js; `getTr()` the current translator.
 * Returns { update(view), render() }.
 */
export function createLights({ api, getTr }) {
  let view = null;
  // A slider being dragged keeps its value until it's let go.
  let dragging = null;
  // The devices on the Wi-Fi, once "Handy hinzufügen" asked the Fritzbox (null: not asked).
  let netDevices = null;

  const send = (path, body) => api('POST', path, body).catch(() => {});
  const swatch = ({ h, s }, brightness) => `hsl(${h} ${Math.max(s, 8)}% ${45 + (100 - s) / 2 * 0.9}% / ${0.35 + brightness / 154})`;
  const time = (iso) => new Date(iso).toLocaleTimeString(getTr().locale, { hour: '2-digit', minute: '2-digit' });

  function onSwitch(dev) {
    return el('button', {
      type: 'button',
      class: 'switch',
      'aria-pressed': String(dev.on),
      'aria-label': dev.name,
      disabled: !dev.online,
      onclick: () => send(`/api/lights/device/${dev.id}`, { on: !dev.on, fade: 1 }),
    }, el('span'));
  }

  function modeToggle(dev) {
    const tr = getTr();
    const btn = (auto) => el('button', {
      type: 'button',
      'aria-pressed': String(dev.auto === auto),
      onclick: () => {
        if (dev.auto !== auto) send(`/api/lights/device/${dev.id}`, { auto });
      },
    }, tr(auto ? 'lightsAuto' : 'lightsManual'));
    return el('div', { class: 'l-mode', role: 'group' }, btn(true), btn(false));
  }

  function slider(dev) {
    const input = el('input', {
      type: 'range', min: 1, max: 100, value: dev.brightness, 'aria-label': getTr()('lightsBrightness'),
    });
    input.addEventListener('input', () => { dragging = dev.id; });
    input.addEventListener('change', () => {
      dragging = null;
      send(`/api/lights/device/${dev.id}`, { brightness: Number(input.value), fade: 1 }); // makes it MANUAL
    });
    return input;
  }

  function bulb(dev) {
    const tr = getTr();
    const sub = !dev.online ? tr('lightsOffline') : dev.on ? `${dev.auto ? tr('lightsAuto') : tr('lightsManual')} · ${dev.brightness} %` : tr('lightsOff');
    const colour = dev.mode === 'colour' ? dev.color : { h: 40, s: Math.round(20 + (100 - dev.temperature) * 0.3) };
    return el(
      'div',
      { class: `l-device${dev.on ? ' on' : ''}${dev.online ? '' : ' gone'}` },
      el(
        'div',
        { class: 'l-head' },
        el('span', { class: 'l-dot', style: dev.on ? `background: ${swatch(colour, dev.brightness)}` : '' }),
        el('div', { class: 'l-text' }, el('span', {}, dev.name), el('span', {}, sub)),
        onSwitch(dev),
      ),
      dev.online ? el('div', { class: 'l-controls' }, modeToggle(dev), dev.on ? slider(dev) : null) : null,
    );
  }

  function plug(dev) {
    const tr = getTr();
    let sub = !dev.online ? tr('lightsOffline') : dev.on ? tr('lightsOn') : tr('lightsOff');
    if (dev.online && dev.on && dev.power !== undefined) sub += ` · ${dev.power} W`;
    const sun = view.sun;
    const sunSwitch = el('button', {
      type: 'button',
      class: 'switch',
      'aria-pressed': String(dev.schedule === 'sun'),
      'aria-label': tr('lightsSunSchedule'),
      onclick: () => api('PUT', `/api/lights/device/${dev.id}`, { schedule: dev.schedule === 'sun' ? null : 'sun' }).catch(() => {}),
    }, el('span'));
    return el(
      'div',
      { class: `l-device${dev.on ? ' on' : ''}${dev.online ? '' : ' gone'}` },
      el(
        'div',
        { class: 'l-head' },
        el('span', { class: 'l-dot plug', style: dev.on ? 'background: var(--accent)' : '' }),
        el('div', { class: 'l-text' }, el('span', {}, dev.name), el('span', {}, sub)),
        onSwitch(dev),
      ),
      el(
        'div',
        { class: 'l-head l-schedule' },
        el('div', { class: 'l-text' }, el('span', {}, tr('lightsSunSchedule')), sun ? el('span', {}, tr('lightsSunTimes', { set: time(sun.set), rise: time(sun.rise) })) : el('span', {}, tr('lightsNoPlace'))),
        sunSwitch,
      ),
    );
  }

  /** The wake-up light: the alarm the phone sent, or set here. */
  function wake() {
    const tr = getTr();
    const w = view.wake;
    const input = el('input', {
      type: 'time', class: 'value-input', value: w ? new Date(w.at).toTimeString().slice(0, 5) : '', 'aria-label': tr('lightsWake'),
    });
    input.addEventListener('change', () => {
      if (input.value) send('/api/wake', { time: input.value });
    });
    const room = w && view.rooms.find((r) => r.id === w.room)?.name;
    const sub = !w ? tr('lightsWakeNone')
      : tr(w.active ? 'lightsWakeActive' : 'lightsWakeSet', { time: time(w.at), room: room ?? '' });
    return el(
      'section',
      { class: 'group' },
      el('div', { class: 'list' }, el(
        'div',
        { class: 'l-device' },
        el(
          'div',
          { class: 'l-head' },
          el('div', { class: 'l-text' }, el('span', {}, tr('lightsWake')), el('span', {}, sub)),
          input,
          w ? el('button', { type: 'button', class: 'text-btn', onclick: () => send('/api/wake', { time: null }) }, tr('lightsWakeClear')) : null,
        ),
      )),
      el('p', { class: 'hint' }, tr('lightsWakeHint')),
    );
  }

  /** Who's home: each person's phone on the Wi-Fi; adding one picks it from the Fritzbox's list. */
  function presence() {
    const tr = getTr();
    const p = view.presence;
    if (!p) return null;
    const rows = p.people.map((person) => el(
      'div',
      { class: `l-device${person.home ? ' on' : ''}` },
      el(
        'div',
        { class: 'l-head' },
        el('span', { class: 'l-dot', style: person.home ? 'background: var(--accent)' : '' }),
        el('div', { class: 'l-text' }, el('span', {}, person.name), el('span', {}, person.home ? tr('presenceHome')
          : tr('presenceAway', { time: person.since ? time(person.since) : '' }))),
        el('button', {
          type: 'button',
          class: 'text-btn',
          onclick: () => {
            if (window.confirm(tr('presenceRemoveConfirm', { name: person.name }))) api('DELETE', `/api/presence/person/${person.id}`).catch(() => {});
          },
        }, tr('presenceRemove')),
      ),
    ));
    const known = new Set(p.people.map((x) => x.mac));
    const picks = (netDevices ?? []).filter((d) => !known.has(d.mac)).map((d) => el(
      'div',
      { class: 'l-device' },
      el(
        'div',
        { class: 'l-head' },
        el('div', { class: 'l-text' }, el('span', {}, d.name || d.mac), el('span', {}, `${d.ip} · ${d.mac}`)),
        el('button', {
          type: 'button',
          class: 'text-btn',
          onclick: () => {
            const name = window.prompt(tr('presenceNamePrompt'));
            if (!name) return;
            netDevices = null;
            api('POST', '/api/presence/person', { name, mac: d.mac }).catch(() => {});
          },
        }, tr('presenceAdd')),
      ),
    ));
    const addBtn = el('button', {
      type: 'button',
      class: 'ghost-btn',
      onclick: () => {
        if (netDevices) {
          netDevices = null;
          render();
          return;
        }
        api('GET', '/api/presence/devices').then((list) => {
          netDevices = list;
          render();
        }).catch(() => {});
      },
    }, tr(netDevices ? 'presenceAddCancel' : 'presenceAddPhone'));
    const sub = !p.configured ? tr('presenceNone') : p.home ? tr('presenceSomeone') : tr('presenceNobody');
    return el(
      'section',
      { class: 'group' },
      el('h2', { class: 'section-label' }, tr('presenceTitle')),
      el('p', { class: 'hint' }, sub + (p.error ? ` · ${tr('presenceFritzError')}` : '')),
      rows.length ? el('div', { class: 'list' }, ...rows) : null,
      picks.length ? el('div', { class: 'list' }, ...picks) : null,
      netDevices && !picks.length ? el('p', { class: 'hint' }, tr('presenceNoDevices')) : null,
      el('div', { class: 'l-scenes' }, addBtn),
      el('p', { class: 'hint' }, tr('presenceHint')),
    );
  }

  /** Apple Home: the setup code and its QR code until paired, then a reset. */
  function homekit() {
    const tr = getTr();
    const hk = view.homekit;
    if (!hk?.running) return null;
    const reset = () => {
      if (window.confirm(tr('homekitResetConfirm'))) api('POST', '/api/homekit/reset').catch(() => {});
    };
    const qrBox = (svg) => {
      const box = el('div', { class: 'l-qr', 'aria-label': tr('homekitQr') });
      box.innerHTML = svg; // our own SVG, from src/homekit.js
      return box;
    };
    const qr = !hk.paired && hk.qr ? qrBox(hk.qr) : null;
    const tvRow = hk.tv ? el(
      'div',
      { class: 'l-device' },
      el(
        'div',
        { class: 'l-head' },
        el('div', { class: 'l-text' }, el('span', {}, tr(hk.tv.paired ? 'homekitTvPaired' : 'homekitTvUnpaired')), el('span', {}, hk.tv.paired ? tr('homekitTvPairedSub') : hk.code)),
      ),
      !hk.tv.paired && hk.tv.qr ? qrBox(hk.tv.qr) : null,
    ) : null;
    return el(
      'section',
      { class: 'group' },
      el('h2', { class: 'section-label' }, 'Apple Home'),
      el('div', { class: 'list' }, el(
        'div',
        { class: 'l-device' },
        el(
          'div',
          { class: 'l-head' },
          el('div', { class: 'l-text' }, el('span', {}, tr(hk.paired ? 'homekitPaired' : 'homekitUnpaired')), el('span', {}, hk.paired ? tr('homekitPairedSub') : hk.code)),
          el('button', { type: 'button', class: 'text-btn', onclick: reset }, tr('homekitReset')),
        ),
        qr,
      ), tvRow),
      el('p', { class: 'hint' }, tr(hk.paired ? 'homekitHintPaired' : 'homekitHint')),
    );
  }

  function render() {
    const root = document.getElementById('l-body');
    if (!root || !view || dragging) return;
    const tr = getTr();
    const scenes = el('div', { class: 'l-scenes' }, ...view.scenes.map((s) => el('button', {
      type: 'button', class: 'ghost-btn', onclick: () => send(`/api/scene/${s.id}`),
    }, s.name)));
    const byId = new Map(view.devices.map((d) => [d.id, d]));
    const groups = view.rooms.filter((r) => r.devices.length).map((r) => ({ name: r.name, devices: r.devices.map((id) => byId.get(id)) }));
    const loose = view.devices.filter((d) => !d.room || !view.rooms.some((r) => r.id === d.room));
    if (loose.length) groups.push({ name: tr('lightsOtherRoom'), devices: loose });
    const sections = groups.map((g) => el(
      'section',
      { class: 'group' },
      el('h2', { class: 'section-label' }, g.name),
      el('div', { class: 'list' }, ...g.devices.map((d) => (d.kind === 'bulb' ? bulb(d) : plug(d)))),
    ));
    root.replaceChildren(...[
      view.devices.length ? scenes : el('p', { class: 'hint' }, tr('lightsNone')),
      ...sections,
      view.devices.length ? wake() : null,
      el('p', { class: 'hint' }, tr('lightsAutoHint')),
      presence(),
      homekit(),
    ].filter(Boolean));
  }

  return {
    update(next) {
      view = next;
      render();
    },
    render,
  };
}
