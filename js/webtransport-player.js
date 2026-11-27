'use strict';
/* ═══════════════════════════════════════════
   WebTransportPlayer — lobby (server) mode's audio transport AND
   playback engine. Composes a PCMPlayer (pcm-player.js) for the actual
   AudioContext scheduling and decodes the relay's Opus stream with
   WebCodecs (see QuicPcmRelay in server.py for the wire format).

   THE SERVER IS THE PLAYER. This class never pauses, never seeks and
   never guesses a position:
     - Pause is server-side: the relay keeps streaming silence and marks
       the timeline "not running". Nothing here suspends the
       AudioContext, so there's no stale client buffer to replay on
       resume.
     - Skip/seek/filter change arrive as a "cut": everything scheduled
       but not yet audible is stopped instantly, then the new audio
       plays.
     - Position (progress bar, lyrics, media session) is read off the
       timeline events the relay embeds in the stream — "the next audio
       frame is at X ms, running or frozen" — anchored to the exact
       AudioContext time that frame plays, so it tracks what you HEAR,
       not when a REST/socket message happened to arrive.
   Socket.IO 'state' broadcasts still drive what track/queue/pause
   button to SHOW (setAnchor/isPaused); setAnchor's position is only a
   fallback until the first in-band timeline event arrives.

   STREAM QUALITY. The relay exposes one endpoint per quality tier
   (/api/lobby/<code>/audio/<tier>), each carrying the SAME timeline at a
   different Opus bitrate. Everything tied to one connection (transport,
   decoder, reassembly buffer, pending timeline events) lives in a
   WtSession; the player owns the playout side (PCMPlayer + timeline).
   Switching quality (switchStream) opens a second session on the new tier
   WHILE THE OLD ONE KEEPS PLAYING, lines the two up by timeline position
   and hands playback over on a frame boundary — no reconnect gap, no
   re-buffering. If the new connection fails, the old stream is untouched.
═══════════════════════════════════════════ */
const WT_MIN_LEAD  = 0.08;  // s of scheduling margin (jitter absorber)
const WT_LEAD_HIGH = 0.60;  // s ahead of the speakers before we assume a backlog...
const WT_LEAD_LOW  = 0.15;  // ...and drop live frames until we're back down to this
const WT_FRAME_MS  = 20;    // one Opus packet
const WT_SWITCH_ALIGN_MS = 3000;   // give up lining two streams up after this long and hard-cut instead
const WT_SWITCH_TIMEOUT_MS = 10000; // whole quality switch (connect + handoff)

/* One WebTransport connection to one quality tier: its transport, Opus
   decoder and wire reassembly. Decoded audio goes to the owning player,
   but only while this session is the ACTIVE one (a pending session is
   just tracking the timeline until it takes over — see _handoff). */
class WtSession {
  constructor(player, quality, codec) {
    this.p = player;
    this.quality = quality;
    this.raw = codec === 'pcm';      // lossless tier: 0x02 packets carry PCM, no decoder needed
    this.transport = null;
    this.decoder = null;
    this.live = false;              // WebTransport session open and not yet dropped
    this.closed = false;            // closed on purpose — drop handlers stay silent
    this.rx = new Uint8Array(0);    // partial length-prefixed message carry-over
    this.ts = 0;                    // µs timestamp handed to the decoder
    this.events = [];               // timeline events waiting for their place in decoded order
    this.inflight = 0;              // chunks submitted to the decoder, outputs not yet seen
    this.evTimer = null;
    // Timeline as this stream sees it: position (ms) of the NEXT decoded
    // frame and whether it's advancing. Used to line two sessions up.
    this.pos = 0;
    this.running = false;
    this.firstOutAt = 0;
  }

  get active() { return this.p._s === this; }

  async open(url, certHashHex) {
    // Missing browser features can't be fixed by retrying — flag them so
    // the self-heal loop doesn't spin forever on them.
    const unsupported = (msg) => Object.assign(new Error(msg), { nonRetryable: true });
    if (typeof WebTransport === 'undefined') throw unsupported('this browser has no WebTransport (needed for the lobby audio stream)');
    if (!this.raw && typeof AudioDecoder === 'undefined') throw unsupported('this browser has no WebCodecs AudioDecoder (needed for the Opus lobby stream)');
    if (!this.raw) {
      const cfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
      const sup = await AudioDecoder.isConfigSupported(cfg);
      if (!sup.supported) throw unsupported('this browser cannot decode Opus via WebCodecs');
      if (this.closed) throw new Error('session closed');
      this.decoder = new AudioDecoder({
        output: (ad) => this._onDecoded(ad),
        error: (e) => { if (!this.closed) console.warn('Opus decoder error:', e); },
      });
      this.decoder.configure(cfg);
    }

    const bytes = certHashHex.match(/../g).map((h) => parseInt(h, 16));
    this.transport = new WebTransport(url, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: new Uint8Array(bytes) }],
    });
    await this.transport.ready;
    if (this.closed) throw new Error('session closed');
    this.live = true;

    // If the session dies on its own (server restart, network drop) the
    // player decides what that means (self-heal for the active stream, a
    // failed switch for a pending one).
    this.transport.closed
      .then(() => this._dropped('Lobby audio connection closed', 'warn', 4000))
      .catch(() => this._dropped('Lobby audio connection dropped — try leaving and rejoining', 'error', 6000));

    const streamsReader = this.transport.incomingUnidirectionalStreams.getReader();
    const { value: stream, done } = await streamsReader.read();
    if (done || !stream) throw new Error('lobby relay never opened an audio stream');
    this._readLoop(stream.getReader());
  }

  _dropped(msg, kind, ms) {
    this.live = false;
    if (this.closed) return;
    this.p._sessionDropped(this, msg, kind, ms);
  }

  async _readLoop(reader) {
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) this._ingest(value);
      }
    } catch (e) {
      if (!this.closed) console.warn('WebTransportPlayer read loop ended:', e);
    }
  }

  // Messages: [uint16 BE length][type u8][body]. type 0 = Opus packet,
  // type 1 = timeline sync [flags u8][positionMs f64 BE] (bit0 running,
  // bit1 cut), type 2 = raw s16le stereo PCM frame (the lossless tier —
  // "decoded" on the spot, in stream order). Stream reads can split/merge
  // messages arbitrarily.
  _ingest(chunk) {
    let buf = chunk;
    if (this.rx.length) {
      buf = new Uint8Array(this.rx.length + chunk.length);
      buf.set(this.rx); buf.set(chunk, this.rx.length);
    }
    let off = 0;
    while (buf.length - off >= 2) {
      const len = (buf[off] << 8) | buf[off + 1];
      if (buf.length - off - 2 < len) break;
      const msg = buf.subarray(off + 2, off + 2 + len);
      off += 2 + len;
      if (!len) continue;
      if (msg[0] === 0) {
        if (this.decoder && this.decoder.state === 'configured') {
          try {
            this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: this.ts, data: msg.subarray(1) }));
            this.inflight++;
          } catch (e) { console.warn('Opus decode failed:', e); }
        }
        this.ts += WT_FRAME_MS * 1000;
      } else if (msg[0] === 2 && this.raw && len > 4) {
        this._onDecoded(this._pcmFrame(msg.subarray(1)));
        this.ts += WT_FRAME_MS * 1000;
      } else if (msg[0] === 1 && len >= 10) {
        const dv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
        const flags = msg[1];
        // Applies right before the audio packet that FOLLOWS it (ts of
        // the next chunk), i.e. in decoded-audio order.
        this.events.push({ ts: this.ts, running: !!(flags & 1), cut: !!(flags & 2), pos: dv.getFloat64(2, false) });
      }
    }
    this.rx = off < buf.length ? buf.slice(off) : new Uint8Array(0);

    // A pending session only applies events as its audio decodes (it has
    // to track the timeline in lockstep with the frames it may take over).
    if (this.events.length && this.active) {
      if (this.inflight <= 0) this._applyEvents(Infinity);   // nothing decoding: apply now (e.g. a cut while the source is still loading)
      else if (!this.evTimer) {
        // Safety net if the decoder ever emits fewer outputs than chunks.
        this.evTimer = setTimeout(() => { this.evTimer = null; this._applyEvents(Infinity); }, 80);
      }
    }
  }

  // Wraps a raw PCM frame in the bits of AudioData the player reads, so it
  // flows through the exact same path (timeline events, handoff, catch-up)
  // as a decoded Opus frame.
  _pcmFrame(b) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const n = b.byteLength >> 2;
    return {
      timestamp: this.ts,
      numberOfFrames: n,
      numberOfChannels: 2,
      copyTo(dst, opts) {
        const ch = opts && opts.planeIndex ? 1 : 0;
        for (let i = 0; i < n; i++) dst[i] = dv.getInt16(i * 4 + ch * 2, true) / 32768;
      },
      close() {},
    };
  }

  _applyEvents(uptoTs) {
    while (this.events.length && this.events[0].ts <= uptoTs) {
      const ev = this.events.shift();
      this.pos = ev.pos;
      this.running = ev.running;
      if (this.active) this.p._applyEvent(ev);
    }
  }

  _onDecoded(ad) {
    this.inflight = Math.max(0, this.inflight - 1);
    try {
      if (this.closed) return;
      this._applyEvents(ad.timestamp);
      // Takeover: the first frames of a pending session are only played
      // once they line up with where the old stream already is.
      const feed = (this.p._next === this) ? this.p._handoff(this) : this.active;
      if (feed) this.p._feedDecoded(ad);
      if (this.running) this.pos += WT_FRAME_MS;
    } finally {
      ad.close();
    }
  }

  close() {
    this.closed = true;
    this.live = false;
    if (this.evTimer) { clearTimeout(this.evTimer); this.evTimer = null; }
    if (this.decoder) { try { this.decoder.close(); } catch (_) {} this.decoder = null; }
    if (this.transport) { try { this.transport.close(); } catch (_) {} this.transport = null; }
  }
}

class WebTransportPlayer {
  constructor() {
    this._pcm = new PCMPlayer();
    this._pcm.minLead = WT_MIN_LEAD;
    this._pcmReady = this._pcm.init(0.8);
    this._closed = false;
    this.onClosed = null;           // set by Lobby._connectMedia — called when the session dies on its own

    this._s = null;                 // the ACTIVE session (what you hear)
    this._next = null;              // a quality switch in flight: the pending session
    this._switch = null;            // { s, resolve, reject } of that switch
    this._catchup = false;
    this._tl = [];                  // playout timeline: [{ when (ctx s), pos (ms), running }]

    // Fallback only — see class comment.
    this._anchorMs = 0;
    this._anchorWall = performance.now();
    this._anchorPaused = true;
  }

  async connect(url, certHashHex, quality = 'high', codec = 'opus') {
    await this._pcmReady;
    if (this._s) { this._s.close(); this._s = null; }
    this._abortSwitch(new Error('reconnecting'));
    const s = new WtSession(this, quality, codec);
    this._s = s;
    try {
      await s.open(url, certHashHex);
    } catch (e) {
      s.close();
      if (this._s === s) this._s = null;
      throw e;
    }
  }

  // The tier currently being heard (null while disconnected).
  get quality() { return this._s ? this._s.quality : null; }

  /* Switch to another quality tier without interrupting playback: open
     the new tier's session in the background, then hand over on a frame
     boundary. Resolves once the new stream is the one playing; rejects
     (old stream untouched) if it can't connect, and with
     `.superseded = true` if a newer switch replaced this one. */
  async switchStream(url, certHashHex, quality, codec = 'opus') {
    await this._pcmReady;
    if (this._closed) throw new Error('player closed');
    if (!this._s) return this.connect(url, certHashHex, quality, codec);
    if (this._s.quality === quality) { this._abortSwitch(Object.assign(new Error('superseded'), { superseded: true })); return; }
    this._abortSwitch(Object.assign(new Error('superseded'), { superseded: true }));
    const s = new WtSession(this, quality, codec);
    this._next = s;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this._failSwitch(s, new Error('timed out switching stream quality')), WT_SWITCH_TIMEOUT_MS);
      this._switch = { s, resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      s.open(url, certHashHex).catch((e) => this._failSwitch(s, e));
    });
  }

  _abortSwitch(err) {
    const sw = this._switch;
    const s = this._next;
    this._switch = null;
    this._next = null;
    if (s) s.close();
    if (sw) sw.reject(err);
  }

  _failSwitch(s, err) {
    if (this._next !== s) return;
    this._abortSwitch(err);
  }

  // The pending session produced its first decoded frame: decide whether
  // it takes over now (true → this frame is played) or must discard the
  // frame because the old stream has already played that stretch (false).
  _handoff(s) {
    const old = this._s;
    if (!old || !old.live) { this._promote(s, true); return true; }   // old one is gone: just take over
    if (!s.firstOutAt) s.firstOutAt = performance.now();
    if (s.running && old.running && s.pos < old.pos - WT_FRAME_MS / 2) {
      // Behind what's already scheduled — skip ahead to the old stream's position.
      if (performance.now() - s.firstOutAt < WT_SWITCH_ALIGN_MS) return false;
      this._promote(s, true);           // couldn't line up: hard cut onto the new stream
      return true;
    }
    this._promote(s, false);             // lined up (or nothing audible to line up while paused)
    return true;
  }

  _promote(s, hardCut) {
    const old = this._s;
    const sw = this._switch;
    this._s = s;
    this._next = null;
    this._switch = null;
    if (hardCut) {
      this._pcm.cutOver(0);
      this._catchup = false;
      this._tl = [{ when: this._pcm.nextStartTime(), pos: s.pos, running: s.running }];
    }
    if (old) old.close();                // closed on purpose: its drop handlers stay silent
    if (sw) sw.resolve();
  }

  _sessionDropped(s, msg, kind, ms) {
    if (s === this._next) { this._failSwitch(s, new Error('the new stream dropped while switching')); return; }
    if (s !== this._s || this._closed) return;
    if (this.onClosed) this.onClosed(); else toast(msg, kind, ms);
  }

  _applyEvent(ev) {
    if (ev.cut) {
      // Skip/seek/filter change/stop: kill everything already scheduled.
      this._pcm.cutOver(0);
      this._tl = [];
      this._catchup = false;
    } else if (this._catchup) {
      return;   // describes audio we're dropping to catch up — the next sync re-anchors
    }
    this._tl.push({ when: this._pcm.nextStartTime(), pos: ev.pos, running: ev.running });
    if (this._tl.length > 64) this._tl.splice(0, this._tl.length - 32);
  }

  _feedDecoded(ad) {
    // Stay live: if a stall/burst left us far ahead of the speakers,
    // drop frames until the backlog has played down — the server is
    // the clock, not our queue.
    const lead = this._pcm.leadSec();
    if (this._catchup) { if (lead <= WT_LEAD_LOW) this._catchup = false; }
    else if (lead > WT_LEAD_HIGH) this._catchup = true;
    if (this._catchup) return;

    const n = ad.numberOfFrames;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    ad.copyTo(L, { planeIndex: 0, format: 'f32-planar' });
    ad.copyTo(R, { planeIndex: ad.numberOfChannels > 1 ? 1 : 0, format: 'f32-planar' });
    this._pcm.feedPlanar(L, R);
  }

  // ── server state mirroring (what the buttons show) + position ──
  // setAnchor is called on every 'state' broadcast. The paused flag is
  // the server's, applied instantly; the position is only used until the
  // in-band timeline has produced one.
  setAnchor(positionMs, paused) {
    this._anchorMs = positionMs;
    this._anchorWall = performance.now();
    this._anchorPaused = paused;
  }

  get isPaused() { return this._anchorPaused; }

  // True while the WebTransport session is open — the heal loop uses this
  // to decide whether the audio side needs rebuilding.
  get connected() { return !!this._s && this._s.live && !this._closed; }

  getPositionMs() {
    const ctx = this._pcm.ctx;
    if (!ctx || !this._tl.length) {
      return this._anchorPaused ? this._anchorMs : this._anchorMs + (performance.now() - this._anchorWall);
    }
    const t = ctx.currentTime - (ctx.outputLatency || 0);   // what's audible now
    while (this._tl.length > 1 && this._tl[1].when <= t) this._tl.shift();
    const ev = this._tl[0];
    if (!ev.running || t <= ev.when) return ev.pos;
    return ev.pos + (t - ev.when) * 1000;
  }

  // Only ever makes sure the AudioContext is allowed to run (autoplay
  // policy). Never used for pausing.
  async resume() {
    await this._pcmReady;
    await this._pcm.resume();
  }

  // Deliberately does NOT touch the AudioContext: pausing is the
  // server's job (it streams silence), so nothing stale is left here.
  pause() { this._anchorPaused = true; }

  setVolume(v) { this._pcm.setVolume(v); }
  getLevels() { return this._pcm.getLevels(); }

  // ── visualizer feeds — identical surface to PCMPlayer ──
  get binCount() { return this._pcm.binCount; }
  getSpectrum(out) { return this._pcm.getSpectrum(out); }
  getWaveform(out) { return this._pcm.getWaveform(out); }
  getBeat() { return this._pcm.getBeat(); }

  async destroy() {
    this._closed = true;
    this._abortSwitch(new Error('player closed'));
    if (this._s) { this._s.close(); this._s = null; }
    await this._pcm.destroy();
  }
}