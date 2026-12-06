/*
 * Mimic browser controller, PC side. Any phone (iPhone included, no app) becomes a Mimic
 * controller: the game shows a QR, the phone opens games/phone/ and talks to this page over a
 * WebRTC DataChannel. Each browser phone shows up in navigator.getGamepads() as a VIRTUAL gamepad
 * shaped exactly like the Mimic app's (Wand / Grip motion pad, or the Pad), so every game and
 * games/lib/mimic.js (MimicController, MimicController.all(), slots, mc.mode) work unchanged.
 *
 * Opt in with one tag (after mimic.js if the page has it):
 *   <script src="../lib/mimic-link.js"></script>
 * Optional attributes on that tag:
 *   data-signal="https://host/signal"  signaling mailbox (default: this server's /signal)
 *   data-phone="https://host/phone/"   phone page (default: this server's /phone/, LAN address when known)
 *   data-button="off" | "bl" | "br" | "tl" | "tr"   the corner "Phone browser" button: none, or its corner.
 *                                      Unset: bottom left, only on pages without a data-mimic-join entry.
 *   data-mode="pad"                    which controller the corner button's QR opens on the phone
 *
 * Page hooks (no JS needed): any element with data-mimic-join gets a "Scan to join" QR
 *   <div data-mimic-join="grip"></div>            mode: wand | grip | pad | '' (phone picks)
 *   <div data-mimic-join="pad" data-size="96"></div>
 *   <div data-mimic-join data-compact></div>      a small "Scan to play" chip that opens the panel
 *   <div data-mimic-join="grip" data-card data-players="2" data-step="Hold it like a bat handle"
 *        data-ready="Point at PLAY and press HOLD"></div>
 *                                                 the big "scan to play" card for a title screen:
 *                                                 QR, three steps, then who is connected (live).
 *                                                 data-card="stack" puts the text under the QR.
 *                                                 Accent: the CSS variable --mml-acc on the element.
 *
 * API (window.MimicLink):
 *   showQR(container?, mode?)  the QR panel inside container, or as a floating panel
 *   hideQR()                   close the floating panel
 *   phones()                   [{ id, name, mode, index, connected, live, rttMs, latencyMs, hz }]
 *                              live: the phone is sending (its player tapped START on it)
 *   rumble(gamepadIndex, strength 0..1, ms, pattern 0..3)  vibrate that browser phone (Android
 *                              only: iOS Safari has no vibration)
 *   game({ name, how, accent, labels })  what the phone shows: the game's name, how to hold the
 *                              phone, its colour, and labels for its keys ({ a: 'HOLD · bowl' ...})
 *                              (labels show on the Grip layout only; Wand and Pad keep their captions)
 *   hint(gamepadIndex | null, text)  a line on that phone's screen (null: every phone), e.g.
 *                              "You're batting: swing as it arrives". '' clears it.
 *   on('join' | 'leave' | 'change', fn)
 *   url(mode?)                 the phone URL the QR encodes
 * MimicController#rumble() reaches browser phones too (wrapped here; mimic.js is not changed),
 * and a virtual Pad's gamepad.vibrationActuator.playEffect() works as on a real pad.
 *
 * Protocol and signaling contract: docs/browser-controller.md.
 */
(function (global) {
  'use strict';
  if (global.MimicLink) return;
  const doc = global.document;
  const script = doc && doc.currentScript;
  const libBase = script && script.src ? script.src.replace(/[^/]*$/, '') : '../lib/';
  const attr = n => (script && script.getAttribute(n)) || null;
  const httpPage = typeof location !== 'undefined' && /^https?:$/.test(location.protocol);
  const cfg = {
    signal: attr('data-signal') || (httpPage ? location.origin + '/signal' : 'http://127.0.0.1:8765/signal'),
    phone: attr('data-phone') || null,
    // corner button: 'off', a corner ('bl' 'br' 'tl' 'tr'), or unset = bottom left, but only on a
    // page without its own data-mimic-join entry (a game that places its QRs keeps its HUD clear)
    button: attr('data-button'),
    mode: attr('data-mode') || '',
    ice: null,   // null: ask the site for TURN credentials (P().iceServers); an array here overrides it
  };
  const sameOriginSignal = httpPage && cfg.signal === location.origin + '/signal';

  // ------------------------------------------------------------------ dependencies
  function load(src, test) {
    if (test()) return Promise.resolve();
    return new Promise((res, rej) => {
      const s = doc.createElement('script');
      s.src = libBase + src; s.onload = () => res(); s.onerror = () => rej(new Error('could not load ' + src));
      doc.head.appendChild(s);
    });
  }
  const ready = Promise.all([load('mimic-proto.js', () => !!global.MimicProto), load('qr.js', () => !!global.MimicQR)]);
  const P = () => global.MimicProto;

  // ------------------------------------------------------------------ state
  const store = (() => { try { return global.sessionStorage; } catch (e) { return null; } })();
  const sget = k => { try { return store && store.getItem(k); } catch (e) { return null; } };
  const sset = (k, v) => { try { if (store) store.setItem(k, v); } catch (e) { /* private mode */ } };
  let room = sget('mimic.link.room');
  const peers = new Map();          // phone id -> peer
  const listeners = { join: [], leave: [], change: [] };
  const emit = (ev, x) => (listeners[ev] || []).forEach(f => { try { f(x); } catch (e) { console.warn(e); } });
  let signal = null, info = null, infoP = null, infoKnown = false;

  function ensureRoom() {
    if (!room) { room = P().randomId(8); sset('mimic.link.room', room); }
    return room;
  }

  // ------------------------------------------------------------------ virtual gamepads
  const nav = global.navigator || {};
  const nativeGet = nav.getGamepads ? nav.getGamepads.bind(nav) : () => [];
  const virtuals = new Map();       // phone id -> { key, index, pad }
  function snapshot(p) {
    const pr = P();
    if (p.mode === 'pad') return pr.padGamepad(0, p.pad, p.stampT || p.ts, p.label);
    const g = pr.motionGamepad(0, p.axes, p.buttons, p.stampT || p.ts, p.label);
    // every recent sample, stamped at capture (createTimeline): a game that reads __samples sees them
    // all, evenly spaced, instead of whichever one was newest when it polled
    g.__samples = p.hist;
    return g;
  }
  function virtualList() {
    const out = [];
    for (const p of peers.values()) {
      if (!p.joined) continue;
      let v = virtuals.get(p.id);
      if (!v) { v = { key: p.id, index: p.index }; virtuals.set(p.id, v); }
      const pad = snapshot(p);
      pad.vibrationActuator = actuator(p);
      v.pad = pad;
      out.push(v);
    }
    return out;
  }
  function getGamepads() {
    const real = nativeGet();
    if (!global.MimicProto) return real;
    // even with no browser phone: a frozen Bluetooth pad must not pass for a live phone
    const list = peers.size ? virtualList() : [];
    const now = performance.now();
    if (!list.length && !Array.from(real || []).some(p => P().isFrozen(p, now))) return real;   // untouched, no copy per frame
    const out = P().mergeGamepads(real, list, now);
    if (!list.length) return out;
    for (const v of list) { const p = peers.get(v.key); if (p) p.index = v.index; }
    return out;
  }
  try { nav.getGamepads = getGamepads; } catch (e) { console.warn('[mimic-link] cannot wrap getGamepads', e); }

  function actuator(p) {
    return {
      type: 'dual-rumble', effects: ['dual-rumble'],
      playEffect(type, o) {
        o = o || {};
        sendRumble(p, Math.max(o.strongMagnitude || 0, o.weakMagnitude || 0), o.duration || 100, 1);
        return Promise.resolve('complete');
      },
      reset() { return Promise.resolve('complete'); },
    };
  }

  function padEvent(type, p) {
    if (!global.dispatchEvent) return;
    try {
      const pads = getGamepads();
      const pad = (p.index !== undefined && pads[p.index]) || snapshot(p);
      const ev = new Event(type);
      Object.defineProperty(ev, 'gamepad', { value: type === 'gamepaddisconnected' ? Object.assign({}, pad, { connected: false }) : pad });
      global.dispatchEvent(ev);
    } catch (e) { /* old browser */ }
  }

  // ------------------------------------------------------------------ rumble
  function sendRumble(p, strength, ms, pattern) {
    if (!p || !p.ctl || p.ctl.readyState !== 'open') return false;
    p.ctl.send(JSON.stringify({ t: 'rumble', s: Math.max(0, Math.min(1, +strength || 0)), ms: Math.max(0, Math.min(1000, Math.round(+ms || 0))), p: pattern & 3 }));
    return true;
  }
  function peerAtIndex(i) { for (const p of peers.values()) if (p.joined && p.index === i) return p; return null; }
  function rumble(index, strength, ms, pattern) { return sendRumble(peerAtIndex(index), strength, ms, pattern || 0); }

  /** MimicController#rumble / #rumbleReady also reach browser phones. Wrapped, mimic.js untouched. */
  function patchMimic() {
    const MC = global.MimicController;
    if (!MC || MC.__mimicWeb) return;
    MC.__mimicWeb = true;
    const orig = MC.prototype.rumble;
    MC.prototype.rumble = function (strength, ms, pattern) {
      const pad = typeof this._findPad === 'function' ? this._findPad() : null;
      if (pad && pad.__mimicWeb) return Promise.resolve(rumble(pad.index, strength, ms, pattern || 0));
      return orig.apply(this, arguments);
    };
    const d = Object.getOwnPropertyDescriptor(MC.prototype, 'rumbleReady');
    if (d && d.get) {
      Object.defineProperty(MC.prototype, 'rumbleReady', {
        configurable: true,
        get() {
          const pad = typeof this._findPad === 'function' ? this._findPad() : null;
          return (pad && pad.__mimicWeb) ? true : d.get.call(this);
        },
      });
    }
  }
  patchMimic();

  // ------------------------------------------------------------------ host: signaling + WebRTC
  function startHost() {
    if (signal) return;
    // a server without the signaling relay (a static host such as the website before it has one)
    // answers /signal-info with 404: never poll its /signal mailbox, which would 404 every second
    if (sameOriginSignal && !infoKnown) { fetchInfo().then(() => { infoKnown = true; if (relayUp()) startHost(); }); return; }
    if (!relayUp()) return;
    ensureRoom();
    sset('mimic.link.active', '1');
    signal = new (P().Signal)(cfg.signal, room, 'host', onSignal, { wait: 8000 });
    if (!cfg.ice && P().iceServers) P().iceServers(cfg.signal);   // fetch TURN credentials now, so the first phone does not wait for them
    // the browser's first RTCPeerConnection sets up its whole network stack (slow on some PCs): do it
    // now, not while the first phone waits for its answer
    try { if (typeof RTCPeerConnection !== 'undefined') new RTCPeerConnection().close(); } catch (e) { /* no WebRTC */ }
    signal.start();
  }

  // candidates of an attempt accept() is still setting up (it awaits the ICE servers): a phone whose
  // game page changed has its offer and all its candidates waiting, and they arrive in one batch.
  // Dropping them left the game with none of the phone's addresses: no link behind 4G NAT.
  const early = new Map();          // `${phone}:${sid}` -> [candidate]
  function onSignal(m) {
    const d = m.data || {};
    if (!P().SAFE_ID.test(m.from || '')) return;
    // a friend's room page (games/room/, ids "v-..."): the online room takes it (mimic-room.js)
    if (/^v-/.test(m.from)) { if (global.MimicRoom) global.MimicRoom._onSignal(m, signal); return; }
    if (m.type === 'offer') accept(m.from, d);
    else if (m.type === 'ice') {
      const p = peers.get(m.from);
      if (!d.c) return;
      if (p && p.sid === d.sid) {
        if (p.pc.remoteDescription) p.pc.addIceCandidate(d.c).catch(() => {});
        else p.iceQ.push(d.c);
      } else if (typeof d.sid === 'string') {
        const k = m.from + ':' + d.sid, q = early.get(k) || [];
        if (!q.length) setTimeout(() => early.delete(k), 30000);
        if (q.length < 64) q.push(d.c);
        early.set(k, q);
      }
    } else if (m.type === 'bye') {
      const p = peers.get(m.from);
      if (p && (!d.sid || p.sid === d.sid)) drop(p, true);
    }
  }

  async function accept(id, d) {
    if (typeof RTCPeerConnection === 'undefined' || typeof d.sdp !== 'string') return;
    if (peers.get(id) && peers.get(id).sid === d.sid) return;      // the same offer seen twice
    const ice = cfg.ice || (P().iceServers ? await P().iceServers(cfg.signal) : [{ urls: 'stun:stun.l.google.com:19302' }]);
    const old = peers.get(id);
    if (old && old.sid === d.sid) return;
    if (old) closePc(old);
    const p = old || { id, n: 0, index: undefined, joined: false };
    Object.assign(p, {
      sid: d.sid, mode: d.mode === 'pad' || d.mode === 'grip' ? d.mode : 'wand', name: String(d.name || 'Phone').slice(0, 24),
      pc: new RTCPeerConnection({ iceServers: ice }), iceQ: [], ctl: null, motion: null, open: false,
      axes: [0, 0, 0, 0, 0, 0], buttons: 0, pad: {}, ts: 0, lastSeq: 0, stampT: 0, hist: [], tl: P().createTimeline(),
      rttMs: null, offset: null, bestRtt: Infinity, latencyMs: null, hz: 0, _cnt: 0, _cntT: now(), t0: now(), pongT: 0,
      liveOnce: false, ready: false,   // a renegotiating phone goes live (and closes the panel) again
    });
    p.label = '';
    const k = id + ':' + d.sid;
    if (early.has(k)) { p.iceQ.push(...early.get(k)); early.delete(k); }
    peers.set(id, p);
    const pc = p.pc, sid = p.sid;
    pc.onicecandidate = e => { if (e.candidate && p.sid === sid) signal.send(id, 'ice', { sid, c: e.candidate.toJSON() }).catch(() => {}); };
    pc.ondatachannel = e => bindChannel(p, e.channel, sid);
    pc.onconnectionstatechange = () => { if (p.sid === sid && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) drop(p); };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: d.sdp });
      for (const c of p.iceQ.splice(0)) pc.addIceCandidate(c).catch(() => {});
      await pc.setLocalDescription(await pc.createAnswer());
      await signal.send(id, 'answer', { sid, sdp: pc.localDescription.sdp });
    } catch (e) {
      console.warn('[mimic-link] offer from', id, 'failed', e);
      if (p.sid === sid) drop(p);
      return;
    }
    // a phone that never opens its channels (blocked network, no TURN) is forgotten
    setTimeout(() => { if (p.sid === sid && !p.open) drop(p); }, 20000);
  }

  function bindChannel(p, ch, sid) {
    ch.binaryType = 'arraybuffer';
    if (ch.label === 'motion') {
      p.motion = ch;
      ch.onmessage = e => { if (p.sid === sid && typeof e.data !== 'string') applyState(p, e.data); };
      return;
    }
    if (ch.label !== 'ctl') return;
    p.ctl = ch;
    ch.onopen = () => { p.open = true; p.pongT = now(); ping(p); };   // silence counts from the open link, not the offer
    if (ch.readyState === 'open') { p.open = true; ping(p); }
    ch.onclose = () => { if (p.sid === sid) drop(p); };
    ch.onmessage = e => {
      if (p.sid !== sid) return;
      if (typeof e.data !== 'string') { applyState(p, e.data); return; }
      let m; try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'hello' || m.t === 'mode') {
        const mode = m.mode === 'pad' || m.mode === 'grip' ? m.mode : 'wand';
        const changed = p.joined && mode !== p.mode;
        if (changed) padEvent('gamepaddisconnected', p);
        p.mode = mode;
        if (m.name) p.name = String(m.name).slice(0, 24);
        // a phone that came through a friend's room page (mimic-room.js): that player is far away
        if (typeof m.guest === 'string' && P().SAFE_ID.test(m.guest)) p.guest = m.guest;
        // the lowest player number no joined phone holds: failed attempts and phones that left don't count
        if (!p.joined) { p.n = freePlayerNumber(p); p.joined = true; getGamepads(); padEvent('gamepadconnected', p); emit('join', publicPeer(p)); }
        else if (changed) { getGamepads(); padEvent('gamepadconnected', p); }
        ch.send(JSON.stringify({ t: 'welcome', player: p.n, index: p.index, game: gameInfo() }));
        if (p.hint == null) p.hint = hintAll;
        if (p.hint) ch.send(JSON.stringify({ t: 'hint', s: p.hint }));
        emit('change', phones());
        renderAll();
      } else if (m.t === 'pong' && typeof m.pc === 'number') {
        p.pongT = now();
        const rtt = now() - m.pc;
        p.rttMs = p.rttMs === null ? rtt : p.rttMs * 0.7 + rtt * 0.3;
        if (typeof m.ph === 'number' && rtt <= p.bestRtt * 1.5 + 2) {
          // phone clock minus PC clock (both performance.timeOrigin + now(), in ms)
          const off = m.ph - (m.pc + rtt / 2 + timeOrigin());
          p.offset = p.offset === null || rtt < p.bestRtt ? off : p.offset * 0.8 + off * 0.2;
          p.bestRtt = Math.min(p.bestRtt, rtt);
        }
        if (global.MimicRec && MimicRec.active) MimicRec.event('link.pong', { id: p.id, pc: +m.pc.toFixed(2), ph: m.ph, rtt: +rtt.toFixed(2), off: p.offset === null ? null : +p.offset.toFixed(2) });
      }
    };
  }

  const now = () => (global.performance ? performance.now() : Date.now());
  const timeOrigin = () => (global.performance && performance.timeOrigin) || 0;

  // a phone that stops answering (its tab was killed without a goodbye, the browser was swiped away)
  // is dropped after this long, instead of the ~30 s the link takes to fail: a rescan then takes the
  // player's place at once. A phone that was only asleep reconnects by itself when it wakes.
  const SILENT_MS = 8000;
  function ping(p) {
    if (!p.ctl || p.ctl.readyState !== 'open') return;
    if (now() - (p.pongT || p.t0) > SILENT_MS) { drop(p); return; }
    p.ctl.send(JSON.stringify({ t: 'ping', pc: now(), rtt: p.rttMs === null ? undefined : Math.round(p.rttMs) }));
    clearTimeout(p.pingT);
    p.pingT = setTimeout(() => ping(p), p.bestRtt === Infinity || (now() - p.t0) < 5000 ? 250 : 1000);
  }

  function applyState(p, buf) {
    const d = P().decode(buf);
    if (!d || d.seq <= p.lastSeq) return;
    // a packet from before a mode switch (the switch itself comes on the reliable channel)
    if ((d.kind === P().KIND.PAD) !== (p.mode === 'pad')) return;
    p.lastSeq = d.seq;
    p.ts = now();
    // the first packet: the player tapped START on the phone (it sends nothing before), so it plays now
    if (!p.liveOnce) {
      p.liveOnce = true;
      emit('change', phones());
      renderAll();
      if (panelOpen() && phones().filter(x => x.live).length >= panelPlayers) closeSoon(1800);
    }
    // on the page's clock at capture (once the clock offset is known), else at arrival
    p.stampT = p.offset !== null ? p.tl.stamp(d.t - p.offset - timeOrigin(), p.ts) : p.ts;
    // recorded sessions keep every packet's phone time, arrival and stamp: the timeline can be redone offline
    // the moment of capture itself: the stamp less the link's one-way floor (half the best ping). The
    // stamp keeps the network's floor in it (a relay's 60+ ms too); a game that times the player's
    // movement against the screen reads `cap`, which is the same on any network
    const cap = p.offset !== null && p.bestRtt < Infinity ? p.stampT - p.bestRtt / 2 : null;
    if (global.MimicRec && MimicRec.active) MimicRec.event('link.pkt', { id: p.id, seq: d.seq, kind: d.kind, cap: +d.t.toFixed(2), arr: +p.ts.toFixed(2), st: +p.stampT.toFixed(2), cp: cap === null ? null : +cap.toFixed(2), off: p.offset === null ? null : +p.offset.toFixed(2), b: d.buttons, ax: d.axes });
    if (d.kind === P().KIND.MOTION) {
      p.axes = d.axes; p.buttons = d.buttons;
      p.hist.push({ t: p.stampT, cap, axes: d.axes, buttons: d.buttons });
      if (p.hist.length > 48) p.hist.splice(0, p.hist.length - 48);
    }
    else p.pad = d.pad;
    // the player has the phone in hand now: any button press closes the floating QR panel (the
    // phone cannot reach its close button)
    if ((d.kind === P().KIND.MOTION ? d.buttons : Object.values(d.pad.buttons).some(Boolean) || d.pad.hat < 8) && panelOpen() && !p.ready) {
      p.ready = true; renderFloating();
      const list = Array.from(peers.values()).filter(x => x.joined);
      // everyone who joined is ready: go (a solo player is never stuck waiting on an empty seat;
      // the games' own lobbies keep a join code for a late second player)
      if (list.every(x => x.ready)) closeSoon(600);
    }
    if (p.offset !== null) {
      const lat = timeOrigin() + p.ts - (d.t - p.offset);
      p.latencyMs = p.latencyMs === null ? lat : p.latencyMs * 0.9 + lat * 0.1;
    }
    p._cnt++;
    const t = now();
    if (t - p._cntT >= 1000) { p.hz = Math.round(p._cnt * 1000 / (t - p._cntT)); p._cnt = 0; p._cntT = t; }
  }

  function freePlayerNumber(self) {
    const taken = new Set(Array.from(peers.values()).filter(q => q !== self && q.joined && q.n).map(q => q.n));
    let n = 1; while (taken.has(n)) n++;
    return n;
  }
  function closePc(p) {
    clearTimeout(p.pingT);
    try { if (p.ctl) p.ctl.onclose = null; p.pc.close(); } catch (e) { /* already gone */ }
  }
  function drop(p, quiet) {
    if (peers.get(p.id) !== p) return;
    closePc(p);
    const was = p.joined;
    if (was) padEvent('gamepaddisconnected', p);
    peers.delete(p.id);
    virtuals.delete(p.id);
    if (was) { emit('leave', publicPeer(p)); emit('change', phones()); }
    renderAll();
  }

  const publicPeer = p => ({
    id: p.id, name: p.name, mode: p.mode, index: p.index, player: p.n, connected: !!(p.joined && p.open), guest: p.guest || null,
    live: !!(p.joined && p.open && p.ts && now() - p.ts < 2500),
    started: !!p.liveOnce,   // it has sent before: not live now means its page closed or its screen went off
    rttMs: p.rttMs === null ? null : Math.round(p.rttMs * 10) / 10,
    latencyMs: p.latencyMs === null ? null : Math.round(p.latencyMs * 10) / 10, hz: p.hz,
  });
  const phones = () => Array.from(peers.values()).filter(p => p.joined).map(publicPeer);

  // ------------------------------------------------------------------ what the phone shows
  // the game's name, how to hold the phone, its colour and its key labels go to every phone in the
  // welcome; a hint is one line on one phone's screen ("You're batting: swing as it arrives")
  let game = {};
  function gameInfo() {
    const o = {
      name: String(game.name || (doc && doc.title) || '').slice(0, 60),
      how: game.how ? String(game.how).slice(0, 160) : undefined,
      accent: /^#[0-9a-f]{3,8}$/i.test(game.accent || '') ? game.accent : undefined,
    };
    if (game.labels && typeof game.labels === 'object') {
      o.labels = {};
      for (const k of Object.keys(game.labels).slice(0, 16)) if (/^[a-z0-9]{1,8}$/.test(k)) o.labels[k] = String(game.labels[k]).slice(0, 60);
    }
    return o;
  }
  function setGame(o) {
    game = Object.assign({}, game, o || {});
    const msg = JSON.stringify({ t: 'game', game: gameInfo() });
    for (const p of peers.values()) if (p.joined && p.ctl && p.ctl.readyState === 'open') p.ctl.send(msg);
  }
  let hintAll = '';   // the last line for every phone: a phone that joins later gets it too
  function hint(index, text) {
    text = String(text == null ? '' : text).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (index === null || index === undefined) hintAll = text;
    for (const p of peers.values()) {
      if (!p.joined || (index !== null && index !== undefined && p.index !== index) || p.hint === text) continue;
      p.hint = text;
      if (p.ctl && p.ctl.readyState === 'open') p.ctl.send(JSON.stringify({ t: 'hint', s: text }));
    }
  }

  // ------------------------------------------------------------------ phone URL
  function fetchInfo() {
    if (!sameOriginSignal) return Promise.resolve(null);
    if (!infoP) infoP = fetch(location.origin + '/signal-info', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null).then(j => (info = j));
    return infoP;
  }
  function phoneBase() {
    if (cfg.phone) return cfg.phone;
    if (!httpPage) return 'http://localhost:8765/phone/';
    // a tunnel to the dev server (serve.py --public): a phone on another network comes in through it
    if (info && info.public && sameOriginSignal) return info.public + '/phone/';
    // the dev server's https twin (serve.py --https): a phone on this Wi-Fi gets its sensors there
    if (info && info.https_port && info.lan && sameOriginSignal) return `https://${info.lan}:${info.https_port}/phone/`;
    if (info && info.lan_bound && info.lan) return `${location.protocol}//${info.lan}:${location.port || (location.protocol === 'https:' ? 443 : 80)}/phone/`;
    // the phone page sits beside lib/: /phone/ on the dev server, /play/phone/ on the site
    const host = location.hostname === '127.0.0.1' ? 'localhost' : location.hostname;
    const dir = new URL('../phone/', new URL(libBase, location.href)).pathname;
    return `${location.protocol}//${host}${location.port ? ':' + location.port : ''}${dir}`;
  }
  function url(mode) {
    ensureRoom();
    const base = phoneBase();
    let u = base + '?room=' + room + (mode ? '&mode=' + mode : '');
    // a recorded local session: the phone files its own log beside the game's (recordings/<session>/)
    const rs = global.MimicRec && MimicRec.session;
    if (rs && info && info.lan && sameOriginSignal) u += '&rec=' + encodeURIComponent(rs);
    try {
      const phoneOrigin = new URL(base).origin;
      const sigDefault = phoneOrigin + '/signal';
      const sig = sameOriginSignal ? location.origin + '/signal' : cfg.signal;
      // the phone page served by the same server (any host name) finds /signal by itself
      // (through a tunnel the phone reaches this server's mailbox at its own origin too)
      if (!(sameOriginSignal && !cfg.phone) && sig !== sigDefault && !(info && info.public && base.startsWith(info.public))) u += '&sig=' + encodeURIComponent(sig);
    } catch (e) { /* keep it short */ }
    return u;
  }
  const usbUrl = mode => `http://localhost:${(httpPage && location.port) || 8765}/phone/?room=${ensureRoom()}${mode ? '&mode=' + mode : ''}`;
  const isDevHttp = () => /^http:/.test(phoneBase()) && sameOriginSignal;

  // ------------------------------------------------------------------ UI
  const C = { bg: '#0A0B0D', panel: '#17191E', raised: '#22252C', line: '#2C3038', text: '#E8EAEE', dim: '#8A909C', acc: '#5EE6D0', good: '#6FD39A', warn: '#F2B866' };
  const APP_URL = 'https://mimic.shing.in/download/';   // the Android app: Bluetooth, the smoothest way to play
  const MODE_ACC = { wand: '#FFB454', grip: '#FF6B4A', pad: '#A68BFF', '': C.acc };
  const SOUND_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l4 6M21 9l-4 6"/></svg>';
  const PHONE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/></svg>';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const qrCache = new Map();
  function qrSvg(u) {
    if (!qrCache.has(u)) qrCache.set(u, global.MimicQR.svg(u, { ecc: 'M', border: 2, dark: '#0A0B0D', light: '#FFFFFF' }));
    return qrCache.get(u);
  }

  const CSS = `
  .mml-root{all:initial;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:${C.text}}
  .mml-btn{position:fixed;left:14px;bottom:14px;z-index:2147483000;display:flex;align-items:center;gap:7px;padding:7px 12px 7px 10px;border-radius:999px;
    background:rgba(23,25,30,.82);border:1px solid ${C.line};color:${C.text};font:600 12px/1 system-ui,sans-serif;letter-spacing:.04em;cursor:pointer;opacity:.62;
    backdrop-filter:blur(6px);transition:opacity .15s,border-color .15s}
  .mml-btn:hover,.mml-btn:focus-visible{opacity:1;border-color:${C.acc};outline:none}
  .mml-btn .n{background:${C.acc};color:${C.bg};border-radius:999px;padding:2px 6px;font-size:11px}
  .mml-btn.hide{display:none}
  .mml-scrim{position:fixed;inset:0;z-index:2147483001;background:rgba(5,6,8,.55);display:flex;align-items:center;justify-content:center;padding:16px}
  .mml-scrim.hide{display:none}
  .mml-panel{background:${C.panel};border:1px solid ${C.line};border-radius:20px;padding:clamp(14px,2.6vh,22px) 22px;width:min(380px,100%);box-shadow:0 24px 70px rgba(0,0,0,.55);color:${C.text};font:14px/1.45 system-ui,sans-serif;position:relative;box-sizing:border-box;max-height:calc(100vh - 32px);overflow:auto}
  .mml-head{display:flex;gap:12px;align-items:flex-start;margin:0 26px clamp(10px,2vh,16px) 0}
  .mml-head svg{width:22px;height:22px;flex:none;margin-top:2px;color:${C.acc}}
  .mml-panel h3{margin:0;font-size:17px;font-weight:650;letter-spacing:.01em;line-height:1.25}
  .mml-sub{color:${C.dim};font-size:13px;margin:3px 0 0}
  .mml-qr{background:#fff;border-radius:14px;padding:10px;width:clamp(170px,34vh,250px);height:clamp(170px,34vh,250px);margin:0 auto;display:block;box-sizing:border-box;box-shadow:0 0 0 4px rgba(94,230,208,.18)}
  .mml-qr svg{width:100%;height:100%;display:block}
  .mml-steps{list-style:none;margin:clamp(10px,2vh,16px) 0 0;padding:0;display:flex;justify-content:center;gap:14px;font-size:12.5px;color:${C.dim};flex-wrap:wrap}
  .mml-steps li{display:flex;align-items:center;gap:6px;white-space:nowrap}
  .mml-steps li b:first-child{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;background:${C.raised};color:${C.text};font-size:11px}
  .mml-steps b{color:${C.text}}
  .mml-modes{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:clamp(8px,1.8vh,14px) 0 4px}
  .mml-modes button{all:unset;cursor:pointer;padding:5px 0;text-align:center;border-radius:999px;border:1px solid ${C.line};color:${C.dim};font-size:12px;font-weight:600;letter-spacing:.04em}
  .mml-modes button.on{color:${C.bg};background:var(--a);border-color:var(--a)}
  .mml-list{margin:clamp(10px,2vh,14px) 0 0;padding:0;list-style:none;display:grid;gap:6px}
  .mml-list li{display:flex;justify-content:space-between;align-items:center;gap:8px;background:${C.raised};border-radius:10px;padding:8px 10px;font-size:13px}
  .mml-list li > span:first-child{display:flex;align-items:center;gap:8px;font-weight:600}
  .mml-list li i{width:8px;height:8px;border-radius:50%;background:${C.warn};flex:none}
  .mml-list li.live i{background:${C.good};box-shadow:0 0 8px ${C.good}}
  .mml-list .s{color:${C.dim};font-variant-numeric:tabular-nums}
  .mml-list .s b{color:${C.text}}
  .mml-list li.empty{background:transparent;border:1px dashed ${C.line};color:${C.dim}}
  .mml-list li.empty i{background:transparent;border:1px solid ${C.dim};width:6px;height:6px}
  .mml-list .ok{color:#7be08a !important;font-weight:700}
  .mml-tip{margin:clamp(8px,1.8vh,14px) 0 0;padding:8px 12px;border-radius:10px;background:rgba(242,184,102,.08);border:1px solid rgba(242,184,102,.25);color:${C.text};font-size:12.5px}
  .mml-tip b{color:${C.warn}} .mml-tip code{font:12px ui-monospace,Consolas,monospace;color:${C.text};background:rgba(255,255,255,.06);padding:1px 4px;border-radius:4px;word-break:break-all}
  .mml-x{all:unset;position:absolute;right:12px;top:10px;cursor:pointer;color:${C.dim};font-size:22px;line-height:1;padding:4px 8px;border-radius:8px}
  .mml-x:hover{color:${C.text};background:${C.raised}}
  .mml-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;color:${C.dim};font-size:12px;margin:clamp(10px,1.8vh,14px) 0 0}
  .mml-copy{all:unset;cursor:pointer;padding:5px 11px;border-radius:999px;border:1px solid ${C.line};color:${C.text};font-size:12px;font-weight:600}
  .mml-copy:hover,.mml-copy:focus-visible{border-color:${C.acc}}
  .mml-app{margin:8px 0 0;color:${C.dim};font-size:11.5px;text-align:left}
  .mml-app a{color:${C.acc};text-decoration:none;font-weight:600}
  .mml-app a:hover{text-decoration:underline}
  @media (max-height:640px){.mml-app{display:none}}
  `;
  const JOIN_CSS = `
  .mml-join{display:inline-flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer;font:600 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:inherit;text-align:center}
  .mml-join .q{background:#fff;border-radius:10px;padding:5px;box-shadow:0 4px 18px rgba(0,0,0,.35);box-sizing:border-box;max-width:var(--mml-qmax,max(64px,14vh));max-height:var(--mml-qmax,max(64px,14vh))}
  .mml-join .q svg{display:block;width:100%;height:100%}
  .mml-join .t{letter-spacing:.08em;text-transform:uppercase;font-size:11.5px}
  .mml-join .u{font-weight:500;opacity:.65;font-size:10.5px;letter-spacing:.02em}
  .mml-chip{all:unset;display:inline-flex;align-items:center;gap:7px;cursor:pointer;padding:7px 13px 7px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.22);
    background:rgba(10,11,13,.45);color:inherit;font:600 12px/1 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase}
  .mml-chip:hover,.mml-chip:focus-visible{border-color:${C.acc};color:#fff}
  .mml-card{--a:var(--mml-acc,${C.acc});display:flex;gap:clamp(14px,1.6vw,22px);align-items:center;padding:clamp(14px,2.2vh,20px);border-radius:18px;box-sizing:border-box;
    background:linear-gradient(160deg,rgba(18,20,26,.86),rgba(10,11,14,.78));border:1px solid rgba(255,255,255,.1);box-shadow:0 18px 50px rgba(0,0,0,.45);
    backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:#EEF0F4;text-align:left;font:14px/1.4 inherit}
  .mml-card.stack{flex-direction:column;text-align:center}
  .mml-card .cq{all:unset;flex:none;cursor:zoom-in;background:#fff;border-radius:14px;padding:9px;box-sizing:border-box;width:var(--mml-q,clamp(150px,24vh,220px));height:var(--mml-q,clamp(150px,24vh,220px));
    box-shadow:0 0 0 4px color-mix(in srgb,var(--a) 35%,transparent),0 0 36px color-mix(in srgb,var(--a) 25%,transparent);transition:width .35s,height .35s,box-shadow .2s}
  .mml-card .cq:hover,.mml-card .cq:focus-visible{box-shadow:0 0 0 4px var(--a),0 0 40px color-mix(in srgb,var(--a) 45%,transparent)}
  .mml-card .cq svg{display:block;width:100%;height:100%}
  .mml-card .cq[hidden]{display:none}
  .mml-card.on .cq{width:var(--mml-q-on,clamp(84px,12vh,112px));height:var(--mml-q-on,clamp(84px,12vh,112px));box-shadow:0 0 0 3px rgba(255,255,255,.12)}
  .mml-card .ct{min-width:0;display:flex;flex-direction:column;gap:clamp(6px,1.2vh,10px)}
  .mml-card .ck{font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:var(--a)}
  .mml-card .ch{font-size:clamp(20px,2.6vh,26px);font-weight:800;letter-spacing:.01em;line-height:1.1}
  .mml-card ol{list-style:none;margin:0;padding:0;display:grid;gap:clamp(4px,.9vh,8px);font-size:clamp(13px,1.6vh,15px)}
  .mml-card ol li{display:flex;align-items:center;gap:10px}
  .mml-card ol li > b:first-child{flex:none;display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;background:color-mix(in srgb,var(--a) 22%,transparent);color:var(--a);font-size:12px}
  .mml-card ol li.done > b:first-child{background:#6FD39A;color:#0A0B0D}
  .mml-card ol li.done{color:rgba(238,240,244,.55)}
  .mml-card ol b{color:#fff}
  .mml-card ul{list-style:none;margin:0;padding:0;display:grid;gap:6px}
  .mml-card ul li{display:flex;align-items:center;gap:9px;font-size:14px;font-weight:650}
  .mml-card ul li i{width:9px;height:9px;border-radius:50%;background:#F2B866;flex:none;animation:mml-pulse 1.1s ease-in-out infinite}
  .mml-card ul li.live i{background:#6FD39A;box-shadow:0 0 10px #6FD39A;animation:none}
  .mml-card ul li small{font-weight:500;opacity:.6;font-size:12px;font-variant-numeric:tabular-nums}
  .mml-card .cs{font-size:13px;opacity:.75;display:flex;align-items:center;gap:8px}
  .mml-card .cs i{width:8px;height:8px;border-radius:50%;background:#F2B866;flex:none;animation:mml-pulse 1.1s ease-in-out infinite}
  .mml-card .cr{font-size:clamp(13px,1.6vh,15px);color:#fff;background:color-mix(in srgb,var(--a) 16%,transparent);border:1px solid color-mix(in srgb,var(--a) 45%,transparent);padding:7px 11px;border-radius:10px}
  .mml-card .cf{font-size:11.5px;opacity:.55}
  .mml-card .cm{display:flex;align-items:center;gap:7px;font-size:12.5px;color:#FFB08A}
  .mml-card.stack ol li,.mml-card.stack ul li,.mml-card.stack .cs{justify-content:center}
  @keyframes mml-pulse{50%{opacity:.35}}
  `;

  let shadow = null, btnEl = null, scrim = null, panelMode = null, inlineHosts = [], hasJoin = false;
  function mountRoot() {
    if (shadow || !doc || !doc.body) return;
    const host = doc.createElement('div');
    host.id = 'mimic-link';
    doc.body.appendChild(host);
    shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    const st = doc.createElement('style'); st.textContent = CSS; shadow.appendChild(st);
    btnEl = doc.createElement('button');
    btnEl.className = 'mml-btn hide';
    btnEl.title = 'Play with your phone’s browser (no app)';
    btnEl.addEventListener('click', e => { e.stopPropagation(); scrim && !scrim.classList.contains('hide') ? hideQR() : showQR(null, cfg.mode); });
    ['mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach(t => btnEl.addEventListener(t, e => e.stopPropagation()));
    shadow.appendChild(btnEl);
    scrim = doc.createElement('div');
    scrim.className = 'mml-scrim hide';
    scrim.addEventListener('click', e => { if (e.target === scrim) hideQR(); });
    ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown'].forEach(t => scrim.addEventListener(t, e => e.stopPropagation()));
    shadow.appendChild(scrim);
    const jst = doc.createElement('style'); jst.textContent = JOIN_CSS; doc.head.appendChild(jst);
    renderButton();
    doc.addEventListener('pointerlockchange', renderButton);
    doc.addEventListener('keydown', e => { if (e.key === 'Escape' && scrim && !scrim.classList.contains('hide')) hideQR(); }, true);
  }
  function renderButton() {
    if (!btnEl) return;
    const n = phones().length;
    const html = PHONE_ICON + '<span>Phone browser</span>' + (n ? `<span class="n">${n}</span>` : '');
    if (btnEl.__html !== html) { btnEl.innerHTML = html; btnEl.__html = html; }
    if (doc.querySelector('[data-mimic-join]')) hasJoin = true;   // once a game shows its own entry, stay out of its HUD
    const pos = cfg.button || (hasJoin ? 'off' : 'bl');
    btnEl.classList.toggle('hide', pos === 'off' || !!doc.pointerLockElement || !relayUp());
    btnEl.style.cssText = pos === 'off' ? '' : `${pos[0] === 't' ? 'top' : 'bottom'}:14px;${pos[1] === 'r' ? 'right' : 'left'}:14px;${pos[0] === 't' ? 'bottom:auto' : 'top:auto'};${pos[1] === 'r' ? 'left:auto' : 'right:auto'}`;
  }

  function panelHtml(mode, closable) {
    const u = url(mode), list = phones();
    // a game that asked for a mode keeps it: the chooser is for pages that let the phone pick
    const modeBtns = !mode || panelPick ? `<div class="mml-modes">${[['', 'Any'], ['grip', 'Grip'], ['wand', 'Wand'], ['pad', 'Pad']]
      .map(([m, l]) => `<button data-m="${m}" class="${m === (mode || '') ? 'on' : ''}" style="--a:${MODE_ACC[m]}">${l}</button>`).join('')}</div>` : '';
    let tip = '';
    if (info && info.public && phoneBase().startsWith(info.public)) {
      tip = `<div class="mml-tip"><b>Online test link:</b> works from any network. If the phone shows a tunnel warning page, tap <b>Visit Site</b> once.</div>`;
    } else if (info && info.https_port && /^https:/.test(phoneBase())) {
      tip = `<div class="mml-tip"><b>Dev Wi-Fi:</b> the phone warns about the certificate once. Tap <b>Advanced → Proceed</b>.</div>`;
    } else if (isDevHttp()) {
      tip = `<div class="mml-tip"><b>No HTTPS:</b> over Wi-Fi only <b>Pad</b> works. For Grip / Wand, plug in by USB, run
        <code>adb reverse tcp:${(httpPage && location.port) || 8765} tcp:${(httpPage && location.port) || 8765}</code> and open
        <code>${esc(usbUrl(mode))}</code>.${info && !info.lan_bound ? ' Wi-Fi scan needs the server started with <code>--lan</code>.' : ''}</div>`;
    }
    const pl = Math.max(1, closable ? panelPlayers : 1);
    return `${closable ? '<button class="mml-x" aria-label="Close">×</button>' : ''}
      <div class="mml-head">${PHONE_ICON}<div><h3>Scan with your phone camera</h3>
      <p class="mml-sub">Your phone becomes the controller. Nothing to install.</p></div></div>
      <div class="mml-qr">${qrSvg(u)}</div>
      <ol class="mml-steps"><li><b>1</b>Scan the code</li><li><b>2</b>Tap <b>START</b> on the phone</li><li><b>3</b>Play</li></ol>
      ${modeBtns}
      ${slotsHtml(list, closable)}
      ${tip}
      <div class="mml-foot"><button class="mml-copy" type="button">Copy link</button><span>${pl > 1 ? `Up to ${pl} phones · ` : ''}iPhone and Android</span></div>
      <p class="mml-app">Android? The <a href="${APP_URL}" target="_blank" rel="noopener">Mimic app</a> plays over Bluetooth too.</p>`;
  }
  /** Joined phones as player rows; in a lobby (panelPlayers > 1) empty seats wait for a scan. */
  function slotsHtml(list, floating) {
    const want = floating ? panelPlayers : 1;
    if (!list.length && want <= 1) return '';
    const lat = p => (p.latencyMs !== null ? Math.max(0, Math.round(p.latencyMs)) + ' ms' : p.rttMs !== null ? Math.round(p.rttMs / 2) + ' ms' : '');
    const rows = list.map(p => `<li style="--a:${MODE_ACC[p.mode]}" class="${p.live ? 'live' : ''}"><span><i></i>Player ${p.player}</span>` +
      `<span class="s">${p.live ? '<b class="ok">READY</b>' + (lat(p) ? ' · ' + lat(p) : '') : 'tap <b>START</b> on the phone'}</span></li>`);
    for (let i = list.length; i < want; i++) rows.push(`<li class="empty"><span><i></i>Player ${i + 1}</span><span class="s">scan to join</span></li>`);
    return `<ul class="mml-list">${rows.join('')}</ul>`;
  }
  function wirePanel(el, mode, closable, rerender) {
    el.querySelectorAll('.mml-modes button').forEach(b => b.addEventListener('click', () => { panelPick = true; rerender(b.dataset.m); }));
    const x = el.querySelector('.mml-x'); if (x) x.addEventListener('click', hideQR);
    const c = el.querySelector('.mml-copy');
    if (c) c.addEventListener('click', () => copyText(url(mode)).then(ok => { c.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(() => { c.textContent = 'Copy link'; }, 1500); }));
  }
  function copyText(t) {
    if (nav.clipboard && nav.clipboard.writeText) return nav.clipboard.writeText(t).then(() => true, () => false);
    return Promise.resolve(false);
  }
  let panelPick = false;   // the player picked a mode in the panel: keep showing the chooser

  function showQR(container, mode, players) {
    return ready.then(() => {
      startHost();
      mountRoot();
      fetchInfo().then(() => renderAll());
      mode = mode === undefined || mode === null ? cfg.mode : mode;
      if (container) {
        const h = { el: container, mode };
        inlineHosts = inlineHosts.filter(x => x.el !== container && x.el.isConnected);
        inlineHosts.push(h);
        renderInline(h);
        return;
      }
      panelMode = mode;
      panelPick = false;
      panelPlayers = Math.max(1, Math.min(8, players | 0 || 1));
      for (const q of peers.values()) q.ready = false;
      renderFloating();
      scrim.classList.remove('hide');
      openedAt = now(); clearTimeout(closeT); closeT = null;
    });
  }
  function hideQR() { clearTimeout(closeT); if (scrim) scrim.classList.add('hide'); }
  let openedAt = 0, closeT = null, panelPlayers = 1;
  const panelOpen = () => !!scrim && !scrim.classList.contains('hide');
  /** Close the floating panel after ms (a phone joined: let its row show first); not in its first 0.8 s. */
  function closeSoon(ms) {
    if (!panelOpen() || closeT) return;
    const wait = Math.max(ms, openedAt + 800 - now());
    if (wait <= 0) { hideQR(); return; }
    closeT = setTimeout(() => { closeT = null; hideQR(); }, wait);
  }
  function renderFloating() {
    if (!scrim || panelMode === null) return;
    const p = scrim.querySelector('.mml-panel') || scrim.appendChild(Object.assign(doc.createElement('div'), { className: 'mml-panel' }));
    p.innerHTML = panelHtml(panelMode, true);
    wirePanel(p, panelMode, true, m => { panelMode = m; renderFloating(); });
  }
  function renderInline(h) {
    if (!h.el.shadowRoot && h.el.attachShadow) { const sr = h.el.attachShadow({ mode: 'open' }); const st = doc.createElement('style'); st.textContent = CSS; sr.appendChild(st); sr.appendChild(Object.assign(doc.createElement('div'), { className: 'mml-panel' })); }
    const root = h.el.shadowRoot || h.el;
    const p = root.querySelector('.mml-panel');
    p.innerHTML = panelHtml(h.mode, false);
    wirePanel(p, h.mode, false, m => { h.mode = m; renderInline(h); });
  }

  // data-mimic-join widgets
  /** A page whose own server has no signaling relay (a plain static host, the site preview) offers no QR: it could not connect. */
  const relayUp = () => !sameOriginSignal || info !== null;
  function renderJoin(el) {
    el.hidden = !relayUp();
    if (el.hidden) return;
    const mode = el.getAttribute('data-mimic-join') || '';
    const u = url(mode);
    if (el.__mml === u + (el.hasAttribute('data-compact') ? 'c' : '')) return;
    el.__mml = u + (el.hasAttribute('data-compact') ? 'c' : '');
    if (el.hasAttribute('data-card')) {
      el.__mml = null;   // a card refreshes with the phones (renderCards), not only when the link changes
      renderCard(el);
    } else if (el.hasAttribute('data-compact')) {
      el.innerHTML = `<button class="mml-chip" type="button">${PHONE_ICON}<span>${esc(el.getAttribute('data-label') || 'Scan to play')}</span></button>`;
    } else {
      const size = Math.max(64, Math.min(320, parseInt(el.getAttribute('data-size'), 10) || 112));
      el.innerHTML = `<div class="mml-join" title="Scan with your phone camera to join (no app needed)"><div class="q" style="width:${size}px;height:${size}px">${qrSvg(u)}</div>` +
        `<div class="t">${esc(el.getAttribute('data-label') || 'Scan to join')}</div><div class="u">phone camera · no app</div></div>`;
    }
    if (!el.__mmlClick) {
      el.__mmlClick = true;
      el.addEventListener('click', e => {
        if (el.hasAttribute('data-card') && !(e.target.closest && e.target.closest('.cq'))) return;
        e.stopPropagation(); showQR(null, el.getAttribute('data-mimic-join') || '', parseInt(el.getAttribute('data-players'), 10) || 1);
      });
      ['mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach(t => el.addEventListener(t, e => e.stopPropagation()));
    }
  }
  /**
   * The title-screen card: a big QR and three steps; once phones come in, who is in (a pulsing dot
   * until the player taps START on the phone, green once it plays), the page's own "what next" line,
   * and a smaller QR for the next player while seats are left.
   */
  function renderCard(el) {
    const mode = el.getAttribute('data-mimic-join') || '';
    const u = url(mode), want = Math.max(1, parseInt(el.getAttribute('data-players'), 10) || 1);
    const list = phones().filter(p => !p.guest);
    const live = list.filter(p => p.live);
    const on = list.length > 0;
    let body;
    if (!on) {
      body = `<div class="ck">${esc(el.getAttribute('data-kicker') || 'Play with your phone')}</div>
        <div class="ch">${esc(el.getAttribute('data-title') || 'Scan to play')}</div>
        <ol><li><b>1</b><span>Point your phone camera at the code</span></li>
        <li><b>2</b><span>Tap <b>START</b> on your phone</span></li>
        <li><b>3</b><span>${esc(el.getAttribute('data-step') || 'Play')}</span></li></ol>
        <div class="cs"><i></i>Waiting for a phone…</div>
        <div class="cf">No app to install · iPhone and Android</div>`;
    } else {
      const rows = list.map(p => `<li class="${p.live ? 'live' : ''}"><i></i>Player ${p.player}<small>${p.live ? 'connected' : p.started ? 'phone stopped: wake it, or scan again' : 'tap START on the phone'}</small></li>`);
      const ready = live.length ? el.getAttribute('data-ready') : '';
      // Chrome starts no sound until this page is clicked or a key pressed, and a phone press doesn't
      // count: a phone-only player would play in silence (no commentary, no music)
      const ua = nav.userActivation;
      const mute = live.length && ua && !ua.hasBeenActive && !el.hasAttribute('data-no-sound-note');
      body = `<div class="ck">${live.length ? (live.length > 1 ? live.length + ' phones ready' : 'Phone ready') : 'Phone found'}</div>
        <ul>${rows.join('')}</ul>
        ${ready ? `<div class="cr">${ready}</div>` : ''}
        ${mute ? `<div class="cm">${SOUND_ICON}Sound is off until you click this screen once</div>` : ''}
        ${live.length < want ? `<div class="cf">${list.some(p => !p.live) ? 'Scan the code to join (again).' : 'Another player? Scan the code with a second phone.'}</div>` : ''}`;
    }
    const html = `<div class="mml-card${on ? ' on' : ''}${el.getAttribute('data-card') === 'stack' ? ' stack' : ''}">` +
      // the code stays until every seat plays: a phone whose page closed lingers here for a while
      `<button class="cq" type="button" title="Show a bigger code"${on && live.length >= want ? ' hidden' : ''}>${qrSvg(u)}</button><div class="ct">${body}</div></div>`;
    if (el.__card !== html) { el.__card = html; el.innerHTML = html; }
  }
  let cardsOn = false;   // boot() turns cards on once qr.js is in, and never on a friend's ?join= page
  if (doc) doc.addEventListener('pointerdown', () => setTimeout(renderCards, 0), { capture: true, once: true });
  function renderCards() { if (doc && cardsOn) doc.querySelectorAll('[data-mimic-join][data-card]').forEach(el => { if (!el.hidden && relayUp()) renderCard(el); }); }

  function scanJoins(root) {
    const els = (root || doc).querySelectorAll ? (root || doc).querySelectorAll('[data-mimic-join]') : [];
    if (!els.length) return;
    ready.then(() => {
      startHost(); mountRoot();
      els.forEach(renderJoin);
      fetchInfo().then(() => { doc.querySelectorAll('[data-mimic-join]').forEach(renderJoin); renderButton(); });
    });
  }
  function watchJoins() {
    scanJoins(doc);
    if (typeof MutationObserver === 'undefined') return;
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.hasAttribute && n.hasAttribute('data-mimic-join')) scanJoins(n.parentNode || doc);
        else if (n.querySelector && n.querySelector('[data-mimic-join]')) scanJoins(n);
      }
    }).observe(doc.body, { childList: true, subtree: true });
  }

  let uiT = null;
  function renderAll() {
    renderButton();
    renderCards();
    if (scrim && !scrim.classList.contains('hide')) renderFloating();
    inlineHosts = inlineHosts.filter(h => h.el.isConnected);
    inlineHosts.forEach(renderInline);
  }
  // refresh latency numbers while a panel is open
  function tickUi() {
    if ((scrim && !scrim.classList.contains('hide')) || inlineHosts.length) renderAll(); else { renderButton(); renderCards(); }
    uiT = setTimeout(tickUi, 1000);
  }

  function boot() {
    patchMimic();
    // a friend's copy of a game in an online room (?join=<room>, mimic-room.js): it hosts no phones of its own
    if (typeof location !== 'undefined' && /[?&]join=/.test(location.search)) {
      // the host's screens mirrored here carry the host's own QR codes: a friend who scanned one would
      // join as a player at the host's screen. Their phone code comes from the room (mimic-room.js).
      const st = doc.createElement('style');
      st.textContent = '[data-mimic-join]{display:none!important}';
      doc.head.appendChild(st);
      return;
    }
    ready.then(() => {
      cardsOn = true;
      mountRoot();
      // a page reload keeps its room: phones that were connected come back by themselves
      if (sget('mimic.link.active')) startHost();
      // leaving the page (next game, reload): close every phone link now, so phones see it at
      // once and offer again to the next page in this tab (same room) instead of waiting ~30 s
      // the page is going: tell each phone so it offers to the next page at once. The channel message
      // rarely leaves before the connection closes (over TURN, almost never), so it also goes as a
      // beacon through the mailbox; without either the phone sat ~30 s on a dead link
      if (global.addEventListener) global.addEventListener('pagehide', () => {
        for (const p of peers.values()) {
          try { if (p.ctl && p.ctl.readyState === 'open') p.ctl.send(JSON.stringify({ t: 'bye' })); } catch (e) { /* gone */ }
          try { if (nav.sendBeacon && room) nav.sendBeacon(`${String(cfg.signal).replace(/\/+$/, '')}/${room}`, new Blob([JSON.stringify({ from: 'host', to: p.id, type: 'bye', data: { sid: p.sid } })], { type: 'text/plain' })); } catch (e) { /* best effort */ }
          closePc(p);
        }
      });
      watchJoins();
      tickUi();
    }).catch(e => console.warn('[mimic-link]', e));
  }
  if (doc) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot); else boot();
  }

  global.MimicLink = {
    ready, showQR, hideQR, phones, rumble, url, hint, game: setGame,
    get room() { return ensureRoomSafe(); },
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    config(o) { Object.assign(cfg, o || {}); qrCache.clear(); renderAll(); },
    start() { return ready.then(startHost); },
    _peers: peers, _onSignal: m => onSignal(m),
  };
  function ensureRoomSafe() { return global.MimicProto ? ensureRoom() : room; }
})(typeof window !== 'undefined' ? window : this);
