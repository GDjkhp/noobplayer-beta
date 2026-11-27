'use strict';
/* ═══════════════════════════════════════════
   Engine — playback control.

   Standalone mode: public methods act directly on the local PCMPlayer,
   fed by this client's own PCM fetch from NodeLink. Gapless playback is
   a client setting (S.gaplessEnabled, default ON — see
   Engine.toggleGapless / UI.updateGaplessButton) that can be switched
   off if the prefetch-ahead bandwidth/data cost isn't wanted. When on,
   it works by predicting whatever track will play next
   (from the queue / loop mode), prefetching its PCM in the background
   while the current track is still playing, and — when the current
   track's stream runs out — splicing the prefetched bytes straight onto
   the SAME AudioContext timeline instead of tearing the player down and
   starting fresh. See `_ensurePreload` / `_spliceGapless` below. When
   off, track changes always go through the plain hard-cut path
   (`_localPlay`), same as before this setting existed.

   Server mode: public methods (for the host) send REST control calls to
   the lobby; actual audio comes from ONE server-side live PCM relay per
   lobby (see server.py's LobbyRelay / QuicPcmRelay), and every client —
   host included — opens a WebTransport session carrying that raw PCM,
   fed straight into a PCMPlayer-backed scheduler (see
   WebTransportPlayer, Lobby._connectMedia). There's no local PCM
   *fetch* (no per-client NodeLink request, no drift correction against
   a file), but the actual sound now IS scheduled client-side by the
   same PCMPlayer engine standalone mode uses: Lobby.onState() calling
   Engine._lobbySync() keeps WebTransportPlayer's UI-facing position
   (its anchor mirror, not the scheduler) in sync with the server's
   authoritative state. Gapless is a lobby-wide, host-controlled setting
   there too (Lobby.gapless in server.py, mirrored into S.gaplessEnabled
   the same way loop mode/autoplay are — see _lobbySync below and
   Engine.toggleGapless), also ON by default. Either way, the relay and
   the client's WebTransport session are untouched by the setting — the
   relay always keeps producing the SAME continuous PCM stream across a
   track boundary, so nobody reconnects regardless. What the setting
   actually controls server-side is whether the NEXT track's audio was
   already buffered ahead of time
   (LobbyRelay.ensure_preload) — off just means the boundary goes quiet
   for a moment while a fresh NodeLink fetch catches up, instead of
   picking up on the next track's audio instantly.
═══════════════════════════════════════════ */
const Engine = {

  /* ───────── low-level: actually fetch + play PCM locally ───────── */
  async _localPlay(track, positionMs = 0) {
    S.current = track;
    S.lyrics = null; S.lyricsType = null; S._lyrLastIdx = -1; S.lyricsFetchedFor = null;

    UI.updatePlayerUI();
    UI.setBuffering(true);

    await this._startPCMStream(track.encoded, positionMs);
    UI.renderQueue();
    this._ensurePreload();
    // Fire-and-forget: keeps the recommendation pool topped up off whatever
    // is playing now, the way the bot's queue_on_start() calls get_rekt().
    this._populateRecommendations(track);
  },

  async _startPCMStream(encodedTrack, positionMs) {
    const gen = ++S.playGen;
    if (S.fetchCtrl) { S.fetchCtrl.abort(); S.fetchCtrl = null; }
    if (S.trackEndTimer) { clearTimeout(S.trackEndTimer); S.trackEndTimer = null; }

    const vol = document.getElementById('vol-sl').value / 100;
    if (!S.player) S.player = new PCMPlayer();
    await S.player.init(vol);
    S.player.seekOffsetMs = positionMs;

    const ctrl = new AbortController();
    S.fetchCtrl = ctrl;
    UI.setBuffering(true);

    let resp;
    try {
      resp = await Backend.openStream(encodedTrack, positionMs, ctrl.signal);
    } catch (e) {
      if (e.name === 'AbortError') return;
      UI.setBuffering(false);
      if (e.message.includes('Failed to fetch') || e.message.includes('NetworkError')) {
        document.getElementById('cors-note').classList.add('show');
      }
      toast(`Stream error: ${e.message}`, 'error', 6000);
      return;
    }

    if (!resp.ok) {
      UI.setBuffering(false);
      const errText = await resp.text().catch(() => '');
      toast(`Stream error ${resp.status}: ${errText}`, 'error', 6000);
      if (resp.status === 404 || resp.status === 503) {
        toast('Check enableLoadStreamEndpoint in NodeLink config.js', 'warn', 8000);
      }
      return;
    }

    const reader = resp.body.getReader();
    let firstChunk = true;

    (async () => {
      try {
        while (true) {
          if (gen !== S.playGen) break;
          const { done, value } = await reader.read();
          if (done) {
            if (gen === S.playGen) this._handleStreamExhausted(gen);
            break;
          }
          if (gen !== S.playGen) break;
          S.player.feed(value);
          if (firstChunk) {
            firstChunk = false;
            UI.setBuffering(false);
            UI.startPosTimer();
            UI.updatePlayPauseIcons();
            UI.updateEQ();
          }
        }
      } catch (e) {
        if (e.name !== 'AbortError' && gen === S.playGen) {
          console.warn('PCM pump error:', e.message);
        }
      }
    })();
  },

  /* ───────── gapless preload / splice ─────────
     Everything below is standalone-mode only. Lobby mode's equivalent
     lives server-side in server.py (LobbyRelay). */

  // Mirrors the exact same rule LobbyRelay._predict_next_track() and
  // _advance_for_gapless() use, so the track we preload is always the
  // track that will actually play next. Recomputed on every queue
  // mutation (add/remove/move/shuffle/clear) and loop-mode change.
  _computeNextTrack() {
    if (S.mode === 'server') return null;
    if (S.loopMode === 'track' && S.current) return S.current;
    if (S.queue.length > 0) return S.queue[0];
    if (S.loopMode === 'queue' && S.current) return S.current; // wraps to itself once the queue drains
    return this._nextAutoTrack();
  },

  // Shared by both the gapless splice and the (fallback) hard-cut path —
  // mutates queue/history/loop state exactly once for whatever track just
  // finished, and returns whatever should play next (or null if nothing
  // should). Keeping this as one function means the two paths can never
  // disagree about what "next" means.
  _advanceQueueState(finishedTrack, { skipTrackLoop = false } = {}) {
    // The `finishedTrack` guard matters: with repeat-one set but nothing
    // currently playing (first track of a session, or right after a stop),
    // there is nothing to repeat — falling through to the queue is what
    // _computeNextTrack predicts, and the two have to agree or the gapless
    // preload buffers a track that never plays. Lobby.advance_track() in
    // server.py carries the same guard for the same reason.
    if (S.loopMode === 'track' && finishedTrack && !skipTrackLoop) return finishedTrack;
    if (finishedTrack) {
      S.history.push(finishedTrack);
    }
    if (S.loopMode === 'queue' && finishedTrack) S.queue.push(finishedTrack);
    if (S.queue.length === 0) this._drainAutoQueue();
    if (S.queue.length > 0) return S.queue.shift();
    return null;
  },

  /* ───────── recommendations / autoplay (standalone) ─────────
     Lobby mode's equivalent lives server-side (populate_recommendations /
     Lobby.drain_auto_queue in server.py) so every client sees the same
     picks; this is the same algorithm run locally for standalone mode.

     Both are ports of the Discord bot's get_rekt(): when a track starts,
     ask the node for tracks like it, drop anything already played or
     queued, shuffle, and park the rest in a side pool. Autoplay drains
     that pool when the queue runs dry; Smart Shuffle empties it into the
     queue on demand. */

  _trackId(t) {
    if (!t) return null;
    return t.info?.identifier || t.encoded || null;
  },

  _selfRequester() {
    const name = (S.mode === 'server' && S.lobby.displayName)
      || Store.getItem('nl_display_name') || 'You';
    return { id: LobbyAPI.userId(), name };
  },

  _playedIds() { return new Set(S.history.map(t => this._trackId(t)).filter(Boolean)); },
  _queuedIds() {
    const ids = S.queue.map(t => this._trackId(t));
    ids.push(this._trackId(S.current));
    return new Set(ids.filter(Boolean));
  },

  // Non-mutating counterpart of _drainAutoQueue — _computeNextTrack needs
  // to know what autoplay WOULD pick without actually picking it.
  _nextAutoTrack() {
    if (S.autoplay !== 'enabled' || !S.autoQueue.length) return null;
    const played = this._playedIds(), queued = this._queuedIds();
    return S.autoQueue.find(t => {
      const id = this._trackId(t);
      return !played.has(id) && !queued.has(id);
    }) || null;
  },

  _drainAutoQueue() {
    if (S.autoplay !== 'enabled' || !S.autoQueue.length) return 0;
    const played = this._playedIds();
    const queued = this._queuedIds();
    let moved = 0;
    for (const t of S.autoQueue) {
      const id = this._trackId(t);
      if (id && (played.has(id) || queued.has(id))) continue;
      queued.add(id);
      S.queue.push(t);
      moved++;
    }
    S.autoQueue = [];
    S.autoQueueCount = 0;
    return moved;
  },

  // The identifier to hand loadtracks to get tracks like this one, or null
  // if the source has no recommendation support. Mirrors lava-lyra's
  // Node.get_recommendations(): YouTube uses its RD… radio playlist, the
  // rest use their plugin's *rec: search prefix.
  _recommendationQuery(track) {
    const info = track?.info || {};
    const source = (info.sourceName || '').toLowerCase().replace(/\s/g, '');
    const id = info.identifier;
    if (!id) return null;
    if (['youtube', 'youtubemusic', 'ytmusic', 'youtube_music'].includes(source)) {
      return `https://www.youtube.com/watch?v=${id}&list=RD${id}`;
    }
    const prefix = { spotify: 'sprec', deezer: 'dzrec', tidal: 'tdrec', jiosaavn: 'jsrec' }[source];
    if (prefix) return `${prefix}:${id}`;
    // SoundCloud/Bandcamp/direct URLs have no recommendation API — searching
    // the artist keeps autoplay alive, just with looser picks.
    if (info.author) return `ytmsearch:${info.author}`;
    return null;
  },

  async _populateRecommendations(seedTrack) {
    if (S.mode === 'server') return 0;   // the server owns this in lobby mode
    if (S.autoplay === 'disabled' || S.recPending) return 0;
    const seed = seedTrack || S.current;
    const query = this._recommendationQuery(seed);
    if (!query) return 0;

    S.recPending = true;
    UI.updateQueueHeader();
    try {
      const data = await Backend.loadtracks(query);
      let tracks = [];
      if (data?.loadType === 'playlist') tracks = data.data?.tracks || [];
      else if (data?.loadType === 'search') tracks = data.data || [];
      else if (data?.loadType === 'track') tracks = data.data ? [data.data] : [];
      tracks = tracks.filter(t => t && t.encoded);

      for (let i = tracks.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
      }

      const played = this._playedIds(), queued = this._queuedIds();
      const have = new Set(S.autoQueue.map(t => this._trackId(t)));
      let added = 0;
      for (const t of tracks) {
        const id = this._trackId(t);
        if (played.has(id) || queued.has(id) || have.has(id)) continue;
        have.add(id);
        t.requester = t.requester || { id: '__auto__', name: 'Autoplay' };
        S.autoQueue.push(t);
        added++;
      }
      // Shuffle the whole pool, not just this batch: batches are appended in
      // the order tracks were played, so without this the front of the pool
      // (what Smart Shuffle / autoplay take first) always comes from the
      // oldest seed.
      for (let i = S.autoQueue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [S.autoQueue[i], S.autoQueue[j]] = [S.autoQueue[j], S.autoQueue[i]];
      }
      S.autoQueueCount = S.autoQueue.length;
      this._ensurePreload();   // autoplay may have just gained a "next track"
      return added;
    } catch (e) {
      console.warn('recommendation fetch failed:', e.message);
      return 0;
    } finally {
      S.recPending = false;
      UI.updateQueueHeader();
    }
  },

  // Call after ANY change that could affect what plays next: queue add /
  // remove / move / shuffle / clear, loop-mode cycling, or a track
  // actually starting. Cheap no-op if the prediction hasn't changed.
  // No-op entirely (and drops any preload already in flight) while
  // S.gaplessEnabled is off — see Engine.toggleGapless.
  _ensurePreload() {
    if (S.mode === 'server') return;
    if (!S.gaplessEnabled) { this._cancelPreload(); return; }
    // The next track is already spliced into the audio timeline and just
    // waiting for the current one to finish being HEARD — queue state
    // hasn't advanced yet, so predicting again would re-preload it.
    if (this._pendingGen === S.playGen) return;
    const next = this._computeNextTrack();
    const wantKey = next ? next.encoded : null;
    const haveKey = S.preload ? S.preload.track.encoded : null;
    if (wantKey === haveKey) return;
    this._cancelPreload();
    if (!next) return;
    this._startPreload(next);
  },

  _cancelPreload() {
    if (S.preload) { try { S.preload.ctrl.abort(); } catch (_) {} S.preload = null; }
  },

  _startPreload(track) {
    const ctrl = new AbortController();
    const pre = { track, chunks: [], reader: null, done: false, error: null, ctrl };
    S.preload = pre;
    (async () => {
      try {
        const resp = await Backend.openStream(track.encoded, 0, ctrl.signal);
        if (S.preload !== pre) return; // superseded while we were connecting
        if (!resp.ok) { pre.error = `HTTP ${resp.status}`; pre.done = true; return; }
        pre.reader = resp.body.getReader();
        while (true) {
          if (S.preload !== pre) return;
          const { done, value } = await pre.reader.read();
          if (done) { pre.done = true; return; }
          if (S.preload !== pre) return;
          pre.chunks.push(value);
        }
      } catch (e) {
        if (e.name !== 'AbortError') { pre.error = e.message; pre.done = true; }
      }
    })();
  },

  // The current track's PCM stream has been fully received (network-side
  // — its audio may still be several seconds from actually finishing
  // playback, since PCMPlayer schedules ahead). If the predicted next
  // track is already preloading (or fully preloaded), splice it directly
  // onto the timeline now — the exact wall-clock moment doesn't matter
  // because PCMPlayer schedules by its own internal `nextTime`, not real
  // time, so this is still sample-accurate whenever it happens to run.
  // Otherwise fall back to the old behavior: wait for the audio to
  // actually finish, then hard-cut to the next track.
  _handleStreamExhausted(gen) {
    if (gen !== S.playGen) return;
    // This stream finished downloading while it is still only queued
    // behind another track's audible tail (see _spliceTrackIn). Its
    // "what's next" decision has to wait until it's actually playing.
    if (this._pendingGen === gen) { this._exhaustedWhilePending = true; return; }
    if (!S.gaplessEnabled) { S.player.scheduleEnd(() => { if (gen === S.playGen) this._onTrackEnd(); }); return; }
    const next = this._computeNextTrack();
    const pre = S.preload;
    if (next && pre && pre.track.encoded === next.encoded && !pre.error) {
      this._spliceGapless(pre);
    } else {
      S.player.scheduleEnd(() => { if (gen === S.playGen) this._onTrackEnd(); });
    }
  },

  _spliceGapless(pre) {
    // Pure prediction — queue/history are NOT mutated here. That happens
    // in _spliceTrackIn's commit, once the current track has actually
    // finished playing (the network stream ends long before the audio
    // does, since PCM downloads much faster than realtime).
    const next = this._computeNextTrack();
    if (!next || next.encoded !== pre.track.encoded) {
      this._cancelPreload();
      const gen = S.playGen;
      S.player.scheduleEnd(() => { if (gen === S.playGen) this._onTrackEnd(); });
      return;
    }
    this._spliceTrackIn(pre, next, { hardCut: false });
  },

  // Splices a preloaded track directly onto the current PCMPlayer — same
  // AudioContext, no re-init, no network refetch for whatever already
  // arrived.
  //   hardCut: true  — interrupt (Next/Previous/explicit play): stop the
  //                    old audio now and switch the UI immediately.
  //   hardCut: false — natural end: the audio is fed right away so it
  //                    lands gaplessly behind the old track's scheduled
  //                    tail, but the track/queue/UI state only flips when
  //                    that boundary is actually reached. (Flipping at
  //                    network-exhaustion made the player jump to the
  //                    next song while the current one was still playing.)
  _spliceTrackIn(pre, next, { hardCut }) {
    const gen = ++S.playGen;
    if (S.fetchCtrl) { S.fetchCtrl.abort(); S.fetchCtrl = null; }
    if (S.trackEndTimer) { clearTimeout(S.trackEndTimer); S.trackEndTimer = null; }
    S.preload = null; // this track is live now, not "the preload" anymore
    this._pendingGen = null;
    this._exhaustedWhilePending = false;

    const showNext = (boundary) => {
      S.current = next;
      S.lyrics = null; S.lyricsType = null; S._lyrLastIdx = -1; S.lyricsFetchedFor = null;
      if (hardCut) S.player.cutOver(0); else S.player.markTrackBoundary(0, boundary);
      UI.updatePlayerUI();
      UI.renderQueue();
      UI.setBuffering(false);
      UI.startPosTimer();
      UI.updatePlayPauseIcons();
      UI.updateEQ();
    };

    const afterShown = () => {
      this._ensurePreload(); // start prefetching whatever comes after THIS track
      this._populateRecommendations(next);
    };

    if (hardCut) showNext();
    else {
      // Where the finished track's scheduled audio ends = where the next begins.
      const boundary = S.player.nextTime;
      this._pendingGen = gen;
      const tick = () => {
        S.trackEndTimer = null;
        if (gen !== S.playGen || !S.player || !S.player.ctx) return;
        // ctx.currentTime freezes while paused, so pausing holds the switch.
        if (S.player.ctx.currentTime < boundary) { S.trackEndTimer = setTimeout(tick, 50); return; }
        this._pendingGen = null;
        const adv = this._advanceQueueState(S.current);
        if (!adv || adv.encoded !== next.encoded) {
          // Queue was edited while the boundary was pending — the audio
          // we spliced in is no longer what should play. Restart properly.
          S.playGen++;
          if (S.fetchCtrl) { S.fetchCtrl.abort(); S.fetchCtrl = null; }
          if (adv) this._localPlay(adv, 0);
          else {
            if (S.posTimer) { clearInterval(S.posTimer); S.posTimer = null; }
            S.current = null;
            UI.updatePlayerUI(); UI.renderQueue();
            toast('Queue finished', 'info', 2000);
          }
          return;
        }
        showNext(boundary);
        afterShown();
        if (this._exhaustedWhilePending) { this._exhaustedWhilePending = false; this._handleStreamExhausted(gen); }
      };
      S.trackEndTimer = setTimeout(tick, 50);
    }

    // Feed whatever already arrived while it was preloading, in order —
    // this is what makes the transition instant instead of waiting on a
    // fresh network round trip.
    for (const chunk of pre.chunks) {
      if (gen !== S.playGen) return;
      S.player.feed(chunk);
    }

    if (pre.done) {
      this._handleStreamExhausted(gen);
    } else {
      (async () => {
        try {
          // _startPreload's own connection may not have finished setting up
          // pre.reader yet (fast repeated skips) — wait rather than assume.
          while (!pre.reader) {
            if (gen !== S.playGen) return;
            if (pre.error || pre.done) return;
            await new Promise(r => setTimeout(r, 10));
          }
          while (true) {
            if (gen !== S.playGen) return;
            const { done, value } = await pre.reader.read();
            if (done) break;
            if (gen !== S.playGen) return;
            S.player.feed(value);
          }
        } catch (e) {
          if (e.name !== 'AbortError') console.warn('gapless pump error:', e.message);
          return;
        }
        if (gen === S.playGen) this._handleStreamExhausted(gen);
      })();
    }

    if (hardCut) afterShown();
  },

  // Entry point for interrupt-driven track changes (skip/prev/explicit
  // play) — tries an instant, gapless hand-off to `track` using whatever's
  // already sitting in the background preload, hard-cutting whatever's
  // currently playing rather than letting it run out naturally (that's
  // the difference from _spliceGapless above). Falls back to the old,
  // audibly-gappy path (_localPlay → full network fetch) only when there's
  // nothing usable preloaded — e.g. the very first track of a session, or
  // skipping again before the preload for THIS jump had a chance to start.
  async _playNowGapless(track) {
    if (!S.gaplessEnabled) { await this._localPlay(track, 0); return; }
    const pre = S.preload;
    const usable = pre && S.player && S.player.ctx && !pre.error && (pre.reader || pre.done)
      && pre.track.encoded === track.encoded;
    if (!usable) { await this._localPlay(track, 0); return; }
    this._spliceTrackIn(pre, track, { hardCut: true });
  },

  _onTrackEnd() {
    // Lobby (server) mode never reaches this — it doesn't run a local PCM
    // stream anymore (see _lobbySync below), so nothing calls _onTrackEnd
    // for it. Track-end there is detected server-side by the relay itself
    // and auto-advances the queue without any client's involvement.
    // Standalone mode only gets here when there was no usable preload to
    // splice in gaplessly (see _handleStreamExhausted) — e.g. the very
    // first track of a session, or a queue change too close to the end.
    const next = this._advanceQueueState(S.current);
    if (next) {
      this._localPlay(next, 0);
    } else {
      if (S.posTimer) { clearInterval(S.posTimer); S.posTimer = null; }
      S.current = null;
      UI.updatePlayerUI(); UI.renderQueue();
      toast('Queue finished', 'info', 2000);
    }
  },

  _stopLocal() {
    S.playGen++;
    this._cancelPreload();
    if (S.fetchCtrl) { S.fetchCtrl.abort(); S.fetchCtrl = null; }
    if (S.trackEndTimer) { clearTimeout(S.trackEndTimer); S.trackEndTimer = null; }
    if (S.posTimer) { clearInterval(S.posTimer); S.posTimer = null; }
    if (S.player) { S.player.destroy(); S.player = null; }
    UI.setBuffering(false);
  },

  /* ───────── public API used by UI event handlers ───────── */

  async playTrack(track) {
    UI.artHint('up');   // override play: artwork enters from the bottom
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can change tracks', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'play', { clientId: S.lobby.clientId, track });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    await this._playNowGapless(track);
    toast(track.info.title, 'success', 2000);
  },

  async togglePause() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ controls playback', 'warn'); return; }
      if (!S.current) { toast('Queue is empty', 'warn'); return; }
      const action = (S.player && !S.player.isPaused) ? 'pause' : 'resume';
      try {
        const r = await LobbyAPI.control(S.lobby.code, action, { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (!S.current) {
      if (S.queue.length > 0) this.playTrack(S.queue.shift());
      else toast('Add tracks first', 'warn');
      return;
    }
    if (!S.player) return;
    if (S.player.isPaused) await S.player.resume(); else S.player.pause();
    UI.updatePlayPauseIcons(); UI.updateEQ();
  },

  async skip() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can skip', 'warn'); return; }
      UI.artHint('next');
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'skip', { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    // Route through the same advance rule the natural track end uses, so
    // "repeat all" still re-queues the skipped track and autoplay still
    // tops up an empty queue. skipTrackLoop: pressing next under "repeat
    // one" should move on rather than replay forever.
    const next = this._advanceQueueState(S.current, { skipTrackLoop: true });
    if (!next) { if (S.current) this.stop(); else toast('Queue is empty', 'warn'); return; }
    UI.artHint('next');
    await this._playNowGapless(next);
  },

  async prev() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can change tracks', 'warn'); return; }
      UI.artHint('prev');
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'prev', { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
      } catch (e) { toast(e.message === 'no previous track' ? 'No previous track' : `Error: ${e.message}`, 'warn'); }
      return;
    }
    if (S.history.length === 0) { toast('No previous track', 'warn'); return; }
    if (S.current) S.queue.unshift(S.current);
    const prevTrack = S.history.pop();
    UI.artHint('prev');
    await this._playNowGapless(prevTrack);
  },

  async stop() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can stop playback', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'stop', { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    this._stopLocal();
    S.current = null; S.queue = [];
    S.autoQueue = []; S.autoQueueCount = 0;
    UI.updatePlayerUI(); UI.renderQueue(); UI.updateQueueHeader();
  },

  // Hold-Stop (see main.js): forget everything that already played, so
  // Previous has nothing to step back to. Queue, smart pool and the current
  // track are untouched.
  async clearHistory() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can clear history', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'clear_history', { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
        toast('History cleared', 'success', 2000);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (S.mode !== 'standalone') return;
    S.history = [];
    toast('History cleared', 'success', 2000);
  },

  async seekTo(posMs) {
    posMs = Math.max(0, posMs);
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can seek', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'seek', { clientId: S.lobby.clientId, positionMs: posMs });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (!S.current) return;
    await this._startPCMStream(S.current.encoded, posMs);
    UI.startPosTimer();
    this._ensurePreload();
  },

  // Returns true on success. opts.silent suppresses the standalone "+ title"
  // toast (the caller shows its own notification).
  async addToQueue(track, opts = {}) {
    if (S.mode === 'server') {
      const op = opts.silent ? null : toast.loading('Adding to queue…');
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/add', { clientId: S.lobby.clientId, track });
        Lobby.applyControlResult(r);
        if (op) op.update(`+ ${track.info.title}`, 'success', 2000);
        return true;
      } catch (e) {
        if (op) op.update(`Error: ${e.message}`, 'error', 5000); else toast(`Error: ${e.message}`, 'error');
        return false;
      }
    }
    track.requester = track.requester || this._selfRequester();
    S.queue.push(track);
    if (!S.current) { const t = S.queue.shift(); this.playTrack(t); }
    else {
      UI.renderQueue();
      if (!opts.silent) toast(`+ ${track.info.title}`, 'success', 2000);
      this._ensurePreload();
    }
    return true;
  },

  // Bulk variant of addToQueue — used by "+ Add All" on a playlist result.
  // In lobby mode this fires ONE request (queue/add_bulk) instead of one
  // per track, letting the server do the current-track/queue split and
  // broadcast once. In standalone mode there's no network call either way
  // (it's all local state), so this just loops addToQueue for that case.
  // opts.shuffle randomises the order first ("Shuffle Add") — the shuffle
  // happens here, before the tracks go out, so it works the same in lobby
  // and standalone mode and doesn't disturb what is already in the queue.
  async addAllToQueue(tracks, opts = {}) {
    if (!tracks || !tracks.length) return;
    if (opts.shuffle) {
      tracks = tracks.slice();
      for (let i = tracks.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
      }
    }
    if (S.mode === 'server') {
      const op = toast.loading(`Adding ${tracks.length} track${tracks.length !== 1 ? 's' : ''} to queue…`);
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/add_bulk', { clientId: S.lobby.clientId, tracks });
        Lobby.applyControlResult(r);
        op.update(`Added ${tracks.length} track${tracks.length !== 1 ? 's' : ''} to queue`, 'success', 2000);
      } catch (e) { op.update(`Error: ${e.message}`, 'error', 5000); }
      return;
    }
    // Standalone: one push + one render (+ one preload check) for the whole
    // batch. Going through addToQueue per track re-rendered the list and
    // re-ran the preload prediction once per track — thousands of times for
    // a big playlist, which froze the main thread (and stuttered the audio).
    const me = this._selfRequester();
    for (const t of tracks) t.requester = t.requester || me;
    S.queue.push(...tracks);
    if (!S.current) { const t = S.queue.shift(); this.playTrack(t); }
    else { UI.renderQueue(); this._ensurePreload(); }
  },

  async removeFromQueue(i) {
    if (S.mode === 'server') {
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/remove', { clientId: S.lobby.clientId, index: i });
        Lobby.applyControlResult(r);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    S.queue.splice(i, 1); UI.renderQueue();
    this._ensurePreload();
  },

  // Moves the queue item at `from` to `to` — backs both the ↑/↓ buttons
  // (adjacent moves) and drag-and-drop reordering (arbitrary moves, i.e.
  // "swap tracks" by dropping one onto another's slot).
  async moveQueueItem(from, to) {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can reorder the queue', 'warn'); return; }
      if (from === to) return;
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/move', { clientId: S.lobby.clientId, fromIndex: from, toIndex: to });
        Lobby.applyControlResult(r);
        if (r.fairSnapped) toast('Fair Queue is on — tracks keep alternating between people', 'info', 3000);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (from === to || from < 0 || from >= S.queue.length || to < 0 || to >= S.queue.length) return;
    const [item] = S.queue.splice(from, 1);
    S.queue.splice(to, 0, item);
    UI.renderQueue();
    this._ensurePreload();
  },

  // indices (optional): queue positions to shuffle among themselves — the
  // queue filter's matches. Everything else stays where it is.
  async shuffleQueue(indices) {
    const part = Array.isArray(indices);
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can shuffle the queue', 'warn'); return; }
      if (!S.queue.length) { toast('Queue is empty', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/shuffle', part ? { clientId: S.lobby.clientId, indices } : { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
        toast(part ? `Shuffled ${indices.length} matching track${indices.length !== 1 ? 's' : ''}` : 'Queue shuffled', 'info', 1500);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (part) {
      const pos = indices.filter(i => i >= 0 && i < S.queue.length);
      const picked = pos.map(i => S.queue[i]);
      for (let i = picked.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [picked[i], picked[j]] = [picked[j], picked[i]];
      }
      pos.forEach((qi, k) => { S.queue[qi] = picked[k]; });
      UI.renderQueue(); toast(`Shuffled ${pos.length} matching track${pos.length !== 1 ? 's' : ''}`, 'info', 1500);
      this._ensurePreload();
      return;
    }
    for (let i = S.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
    }
    UI.renderQueue(); toast('Queue shuffled', 'info', 1500);
    this._ensurePreload();
  },

  // Smart Shuffle — pull recommendations based on what's playing into the
  // queue, then shuffle the whole thing so they interleave with what people
  // actually picked instead of piling up at the end. Same command the bot
  // exposes as `smart`.
  async smartShuffle(count = 20) {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can run Smart Shuffle', 'warn'); return; }
      if (!S.current) { toast('Play something first — recommendations come from the current track', 'warn'); return; }
      const op = toast.loading('Finding tracks like this one…');
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/smart', { clientId: S.lobby.clientId, count });
        Lobby.applyControlResult(r);
        op.update(r.added ? `Smart Shuffle · +${r.added} tracks` : 'No new recommendations found', r.added ? 'success' : 'warn', 2500);
      } catch (e) { op.update(`Error: ${e.message}`, 'error', 5000); }
      return;
    }

    if (!S.current) { toast('Play something first — recommendations come from the current track', 'warn'); return; }
    if (S.autoQueue.length < count) {
      const op = toast.loading('Finding tracks like this one…');
      try { await this._populateRecommendations(); } finally { op.dismiss(); }
    }

    // Shuffle the pool BEFORE taking from it, so the picks aren't just the
    // first ones parked (which come from the earliest-played seeds).
      for (let i = S.autoQueue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [S.autoQueue[i], S.autoQueue[j]] = [S.autoQueue[j], S.autoQueue[i]];
      }
    const played = this._playedIds(), queued = this._queuedIds();
    const added = [], leftover = [];
    for (const t of S.autoQueue) {
      const id = this._trackId(t);
      if (added.length < count && !played.has(id) && !queued.has(id)) { queued.add(id); added.push(t); }
      else leftover.push(t);
    }
    S.autoQueue = leftover;
    S.autoQueueCount = leftover.length;
    S.queue.push(...added);
    for (let i = S.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
    }
    UI.renderQueue();
    this._ensurePreload();
    toast(added.length ? `Smart Shuffle · +${added.length} tracks` : 'No new recommendations found',
          added.length ? 'success' : 'warn', 2500);
  },

  // Fair Queue is an ON/OFF state (default ON), host-controlled and shared
  // by the whole lobby. While on, the server re-balances the queue between
  // whoever added each track after every queue operation, so there's
  // nothing to click per-rebalance any more. Standalone has a single
  // requester, so the button is disabled there (see UI.updateFairButton).
  async toggleFair() {
    if (S.mode !== 'server') return;
    if (!UI.canControl()) { toast('Only the host or a DJ can change Fair Queue', 'warn'); return; }
    try {
      const r = await LobbyAPI.control(S.lobby.code, 'fair', { clientId: S.lobby.clientId, enabled: !S.fairEnabled });
      Lobby.applyControlResult(r);
      toast(`Fair Queue: ${r.state.fair ? 'ON' : 'OFF'}`, 'info', 1500);
    } catch (e) { toast(`Error: ${e.message}`, 'error'); }
  },

  // indices (optional): remove only these queue positions (the queue filter's
  // matches) instead of emptying the whole queue.
  async clearQueue(indices) {
    const part = Array.isArray(indices);
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can clear the queue', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'queue/clear', part ? { clientId: S.lobby.clientId, indices } : { clientId: S.lobby.clientId });
        Lobby.applyControlResult(r);
        toast(part ? `Removed ${r.removed} matching track${r.removed !== 1 ? 's' : ''}` : `Queue cleared (${r.removed} removed)`, 'info', 1500);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    if (part) {
      const gone = new Set(indices);
      S.queue = S.queue.filter((_, i) => !gone.has(i));
      UI.renderQueue(); UI.updateQueueHeader();
      toast(`Removed ${gone.size} matching track${gone.size !== 1 ? 's' : ''}`, 'info', 1500);
      this._ensurePreload();
      return;
    }
    S.queue = [];
    S.autoQueue = []; S.autoQueueCount = 0;
    UI.renderQueue(); UI.updateQueueHeader(); toast('Queue cleared', 'info', 1500);
    this._ensurePreload();
  },

  async cycleLoop() {
    const modes = ['none', 'track', 'queue'];
    const next = modes[(modes.indexOf(S.loopMode) + 1) % 3];

    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can change loop mode', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'loop', { clientId: S.lobby.clientId, mode: next });
        Lobby.applyControlResult(r);   // loopMode comes back in the state, UI follows
        toast(`Loop: ${next.toUpperCase()}`, 'info', 1500);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }

    S.loopMode = next;
    UI.updateLoopButton();
    toast(`Loop: ${next.toUpperCase()}`, 'info', 1500);
    this._ensurePreload();
  },

  // Autoplay: 'enabled' keeps the queue topped up with recommendations when
  // it runs dry, 'partial' still collects them (so Smart Shuffle works) but
  // never auto-queues, 'disabled' does neither.
  async cycleAutoplay() {
    const modes = ['enabled', 'partial', 'disabled'];
    const next = modes[(modes.indexOf(S.autoplay) + 1) % 3];

    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can change autoplay', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'autoplay', { clientId: S.lobby.clientId, mode: next });
        Lobby.applyControlResult(r);
        toast(`Autoplay: ${next}`, 'info', 1500);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }

    S.autoplay = next;
    if (next === 'disabled') { S.autoQueue = []; S.autoQueueCount = 0; }
    else this._populateRecommendations();
    UI.updateQueueHeader();
    this._ensurePreload();
    toast(`Autoplay: ${next}`, 'info', 1500);
  },

  // Gapless preload/splice. Standalone mode: client-local (see the
  // "gapless preload / splice" section up top). Lobby mode: the SAME
  // setting lives server-side (Lobby.gapless in server.py) — the host
  // toggles it through a control endpoint and it's mirrored to everyone
  // via state, exactly like loop mode / autoplay (see Engine._lobbySync).
  // Defaults OFF either way; the standalone side is persisted in
  // the Store (IndexedDB) so the choice survives a reload.
  async toggleGapless() {
    if (S.mode === 'server') {
      if (!UI.canControl()) { toast('Only the host or a DJ can change gapless playback', 'warn'); return; }
      try {
        const r = await LobbyAPI.control(S.lobby.code, 'gapless', { clientId: S.lobby.clientId, enabled: !S.gaplessEnabled });
        Lobby.applyControlResult(r);
        toast(`Gapless playback: ${r.state.gapless ? 'ON' : 'OFF'}`, 'info', 1500);
      } catch (e) { toast(`Error: ${e.message}`, 'error'); }
      return;
    }
    S.gaplessEnabled = !S.gaplessEnabled;
    try { Store.setItem('nl_gapless', S.gaplessEnabled ? '1' : '0'); } catch (_) {}
    if (S.gaplessEnabled) this._ensurePreload(); else this._cancelPreload();
    UI.updateGaplessButton();
    toast(`Gapless playback: ${S.gaplessEnabled ? 'ON' : 'OFF'}`, 'info', 1500);
  },

  // Streaming quality (lobby mode only — standalone plays raw PCM). Local
  // to this listener, so the host, DJs and everyone else can all set it:
  // nothing is sent to the server. The relay exposes one endpoint per
  // tier, so switching just opens the new tier's stream next to the
  // playing one and hands over on a frame boundary (see
  // WebTransportPlayer.switchStream) — playback never stops. The choice is
  // remembered, and every (re)connect afterwards opens that tier.
  async setStreamQuality(id) {
    if (S.mode !== 'server' || !S.lobby.active) return;
    const q = S.qualities.find(x => x.id === id);
    if (!q) { UI.updateQualitySelect(); return; }
    S.streamQuality = id;
    try { Store.setItem('nl_stream_quality', id); } catch (_) {}
    UI.updateQualitySelect();
    const player = S.player;
    if (!player || !player.connected) return;   // not streaming right now — the next connect opens this tier
    try {
      const info = await LobbyAPI.quicInfo();
      await player.switchStream(LobbyAPI.quicUrl(S.lobby.code, info, id), info.certHashHex, id, q.codec);
      toast(`Streaming quality: ${q.label}`, 'info', 1500);
    } catch (e) {
      if (e && e.superseded) return;   // a newer pick took over
      // The old stream is still playing — show what's actually in use.
      const cur = S.qualities.find(x => x.id === player.quality);
      if (cur) S.streamQuality = cur.id;
      UI.updateQualitySelect();
      toast(`Couldn't switch quality: ${e.message}`, 'error', 4000);
    }
  },

  /* ───────── called by Lobby.onState() to drive WebTransportPlayer off server-authoritative state ─────────
     Lobby mode no longer runs a local NodeLink PCM fetch at all — the
     server produces the track's PCM once and fans it out raw over QUIC
     (see QuicPcmRelay in server.py), so the client here just reads that
     stream into a WebTransportPlayer (see Lobby._connectMedia) and
     reflects play/pause. There's no drift correction against a file
     because there's nothing to drift: the server IS the single source of
     the actual audio, not just a position number every client has to
     independently chase with its own PCM fetch.

     Gapless note: a gapless server-side advance (current track ends
     naturally and LobbyRelay stitches the next one into the SAME PCM
     relay — see server.py) changes `currentTrack` without any reconnect
     on this end at all — WebTransportPlayer just keeps reading more PCM
     off the same session. Nor does a hard cut (skip/seek,
     `relayGen` bumping) — it's just more audio arriving in that same
     continuous stream.

     Latency note: unlike the old WebRTC relay (near-zero, tens-of-ms
     jitter buffer), listeners genuinely sit a bit behind the server's
     authoritative position — network transit plus however much the
     PCMPlayer scheduler inside WebTransportPlayer buffers ahead (see
     pcm-player.js). State from the server is still applied here as soon
     as it arrives (no deferred-swap dance to compensate — that would
     mean estimating and tracking that buffer lag itself, which isn't
     done here), so the progress bar reflects the server's position, not
     necessarily the exact instant of audio currently audible. This is
     the accepted trade-off of moving off WebRTC — see the module
     docstring in
     server.py. */
  async _lobbySync(state) {
    if (!S.player) S.player = new WebTransportPlayer();

    // Loop mode, autoplay and the recommendation pool are the SERVER's in
    // lobby mode — the host mutates them through the control endpoints and
    // every client just mirrors whatever comes back, so the loop button and
    // autoplay chip read the same on every screen in the room.
    S.loopMode = state.loopMode || 'none';
    S.autoplay = state.autoplay || 'enabled';
    S.autoQueueCount = state.autoQueueCount || 0;
    // Gapless is the SERVER's setting in lobby mode too (see server.py's
    // Lobby.gapless / LobbyRelay.ensure_preload) — the host toggles it
    // through the same control endpoint as loop/autoplay, and every
    // client's Gapless button just mirrors whatever comes back, same
    // reasoning as the two lines above.
    S.gaplessEnabled = !!state.gapless;
    // Fair Queue: same story — the server's ON/OFF state, mirrored.
    S.fairEnabled = state.fair !== false;
    UI.updateLoopButton();
    UI.updateGaplessButton();
    UI.updateFairButton();
    UI.updateQualitySelect();
    UI.updateQueueHeader();
    UI.renderQueue();

    if (!state.currentTrack) {
      // Nothing queued right now — but the relay deliberately keeps the
      // SAME PCM stream flowing rather than tearing the session down
      // (it feeds silence frames instead; see the idle wait in
      // server.py's LobbyRelay._run), so there's nothing to reconnect
      // here either.
      S.current = null;
      S.player.setAnchor(state.positionMs, true);  // freeze position reporting; don't touch audio.paused
      if (S.posTimer) { clearInterval(S.posTimer); S.posTimer = null; }
      UI.updatePlayerUI();
      return;
    }

    const trackChanged = !S.current || S.current.encoded !== state.currentTrack.encoded;
    S.lobby.relayGen = state.relayGen;  // diagnostic only now — see Debug tab; nothing client-side reacts to it changing
    if (trackChanged) {
      S.lyrics = null; S.lyricsType = null; S._lyrLastIdx = -1; S.lyricsFetchedFor = null;
    }
    S.current = state.currentTrack;

    // Pause/seek/position are the SERVER's: it keeps streaming (silence
    // while paused) with the track position embedded in the stream, and
    // the player reads its clock from that (see WebTransportPlayer). The
    // client never pauses its own audio. The anchor set here is only the
    // fallback until that in-band timeline arrives, and drives isPaused
    // for the buttons; resume() just makes sure the AudioContext is
    // allowed to run.
    S.player.setAnchor(state.positionMs, state.paused);
    try { await S.player.resume(); } catch (_) {}

    UI.updatePlayerUI();
    UI.startPosTimer();
  },
};