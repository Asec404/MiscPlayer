// Web Audio engine with two playback decks (A and B) for crossfading.
//
// Signal chain (built lazily on the first playback gesture):
//
//   <audio id="audio">  → MediaElementSource → fade GainNode ─┐
//                                                             ├→ mixer GainNode
//   <audio id="audioB"> → MediaElementSource → fade GainNode ─┘
//     → BiquadFilter(60Hz lowshelf) → BiquadFilter(230Hz peaking)
//     → BiquadFilter(910Hz peaking) → BiquadFilter(3.6kHz peaking)
//     → BiquadFilter(14kHz highshelf) → AnalyserNode → master GainNode
//     → destination
//
// Only one deck is active at a time. The other one stays silent (fade gain 0)
// until a crossfade starts: the incoming deck's fade gain ramps 0→1 while the
// outgoing deck's gain ramps 1→0 over the configured duration, after which the
// outgoing deck is paused and unloaded.
//
// Once the graph exists the <audio> elements stay at volume 1: volume, mute
// and ReplayGain normalisation live on the master GainNode with a short
// smoothing ramp; per-deck fade gains handle crossfades. Without Web Audio the
// elements themselves carry the master volume and crossfades fall back to an
// instant switch.

export const EQ_MIN_DB = -12;
export const EQ_MAX_DB = 12;

/** Five equalizer bands: frequency, filter type and label. */
export const EQ_BANDS = [
  { freq: 60, type: "lowshelf", q: null, label: "60 Гц" },
  { freq: 230, type: "peaking", q: 1.0, label: "230 Гц" },
  { freq: 910, type: "peaking", q: 1.0, label: "910 Гц" },
  { freq: 3600, type: "peaking", q: 1.0, label: "3.6 кГц" },
  { freq: 14000, type: "highshelf", q: null, label: "14 кГц" },
];

/** Built-in equalizer presets (gains in dB per band). */
export const EQ_PRESETS = {
  Flat: [0, 0, 0, 0, 0],
  "Bass Boost": [8, 5, 1, 0, 1],
  Vocal: [-2, -1, 3, 5, 2],
  Electronic: [5, 3, -2, 2, 5],
  Rock: [4, 2, -2, 3, 4],
};

export class AudioEngine {
  constructor(audioA, audioB) {
    this.decks = [
      { el: audioA, name: "A", source: null, fadeGain: null },
      { el: audioB, name: "B", source: null, fadeGain: null },
    ];
    for (const deck of this.decks) deck.el.volume = 1;

    /** Index of the deck that owns the current track (0 = A, 1 = B). */
    this.active = 0;

    this.ctx = null;
    this.mixer = null;
    this.filters = [];
    this.analyser = null;
    this.gain = null;
    this.freqData = null;

    this.volume = 0.8;
    this.muted = false;
    /** Linear volume multiplier from ReplayGain (1 = no normalisation). */
    this.normalization = 1;
    this.bandValues = [0, 0, 0, 0, 0];

    /** True from the moment a crossfade is prepared until the old deck stops. */
    this.crossfading = false;
    this.crossfadeTimer = 0;
  }

  get activeDeck() {
    return this.decks[this.active];
  }

  get inactiveDeck() {
    return this.decks[1 - this.active];
  }

  get activeAudio() {
    return this.decks[this.active].el;
  }

  get inactiveAudio() {
    return this.decks[1 - this.active].el;
  }

  /** Master gain target (volume × sleep fade × ReplayGain, 0 when muted). */
  masterTarget() {
    return this.muted ? 0 : this.volume * this.normalization;
  }

  /**
   * Create the Web Audio graph exactly once. Safe to call repeatedly.
   * Throws if Web Audio itself is unavailable (callers fall back to the
   * plain <audio> elements).
   */
  ensureGraph() {
    if (this.ctx) return;

    let ctx = null;
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio API недоступен");
      ctx = new Ctor();

      const mixer = ctx.createGain();
      mixer.gain.value = 1;

      for (const deck of this.decks) {
        const source = ctx.createMediaElementSource(deck.el);
        const fadeGain = ctx.createGain();
        fadeGain.gain.value = deck === this.activeDeck ? 1 : 0;
        source.connect(fadeGain);
        fadeGain.connect(mixer);
        deck.source = source;
        deck.fadeGain = fadeGain;
      }

      let node = mixer;
      const filters = EQ_BANDS.map((band, index) => {
        const filter = ctx.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.freq;
        if (band.q != null) filter.Q.value = band.q;
        filter.gain.value = this.bandValues[index] || 0;
        node.connect(filter);
        node = filter;
        return filter;
      });

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.8;
      node.connect(analyser);

      const gain = ctx.createGain();
      gain.gain.value = this.masterTarget();
      analyser.connect(gain);
      gain.connect(ctx.destination);

      this.ctx = ctx;
      this.mixer = mixer;
      this.filters = filters;
      this.analyser = analyser;
      this.gain = gain;
      this.freqData = new Uint8Array(analyser.frequencyBinCount);

      // Volume is now handled by the GainNodes, not by the media elements.
      for (const deck of this.decks) deck.el.volume = 1;
    } catch (err) {
      if (ctx) {
        try {
          ctx.close();
        } catch {
          /* ignore */
        }
      }
      this.ctx = null;
      this.mixer = null;
      this.filters = [];
      this.analyser = null;
      this.gain = null;
      this.freqData = null;
      for (const deck of this.decks) {
        deck.source = null;
        deck.fadeGain = null;
      }
      throw err;
    }
  }

  /**
   * Build/resume the audio context. Must be called from a user gesture path.
   * Returns false when the Web Audio graph could not be created.
   */
  async resume() {
    let ok = true;
    try {
      this.ensureGraph();
    } catch (err) {
      ok = false;
      console.error("[engine] Web Audio graph unavailable:", err);
    }
    if (this.ctx && this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch (err) {
        console.warn("[engine] AudioContext.resume failed:", err);
      }
    }
    return ok;
  }

  /** Push volume/mute/normalisation to the master GainNode (or element fallback). */
  applyGain() {
    const target = this.masterTarget();
    if (this.gain && this.ctx) {
      const now = this.ctx.currentTime;
      this.gain.gain.cancelScheduledValues(now);
      this.gain.gain.setTargetAtTime(target, now, 0.018);
      for (const deck of this.decks) deck.el.volume = 1;
      if (!this.crossfading) {
        for (const deck of this.decks) {
          if (!deck.fadeGain) continue;
          const value = deck === this.activeDeck ? 1 : 0;
          deck.fadeGain.gain.cancelScheduledValues(now);
          deck.fadeGain.gain.setTargetAtTime(value, now, 0.01);
        }
      }
    } else {
      // Graph not built yet (or failed): the elements are the gain stage.
      for (const deck of this.decks) {
        let value = 0;
        if (this.crossfading) {
          // Pending crossfade without Web Audio: keep the outgoing deck audible.
          value = deck === this.activeDeck ? 0 : target;
        } else {
          value = deck === this.activeDeck ? target : 0;
        }
        deck.el.volume = value;
      }
    }
  }

  setVolume(volume) {
    const next = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0;
    this.volume = next;
    this.applyGain();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyGain();
  }

  /**
   * Set the linear ReplayGain multiplier (1 disables normalisation).
   * Clamped to a sane 0.05..4 range so a broken tag cannot blow up the output.
   */
  setNormalization(factor) {
    const value = Number.isFinite(factor) ? Math.min(4, Math.max(0.05, factor)) : 1;
    this.normalization = value;
    this.applyGain();
  }

  /** Update one equalizer band (dB, clamped to ±12). */
  setBand(index, db) {
    if (index < 0 || index >= EQ_BANDS.length) return;
    const value = Math.min(EQ_MAX_DB, Math.max(EQ_MIN_DB, Number.isFinite(db) ? db : 0));
    this.bandValues[index] = value;

    const filter = this.filters[index];
    if (filter && this.ctx) {
      const now = this.ctx.currentTime;
      filter.gain.cancelScheduledValues(now);
      filter.gain.setTargetAtTime(value, now, 0.02);
    }
  }

  setBands(values) {
    for (let i = 0; i < EQ_BANDS.length; i++) {
      this.setBand(i, Array.isArray(values) ? values[i] : 0);
    }
  }

  getBandValues() {
    return [...this.bandValues];
  }

  /** Latest time-domain frequency magnitudes (0..255 per bin) or null. */
  getFrequencyData() {
    if (!this.analyser || !this.freqData) return null;
    this.analyser.getByteFrequencyData(this.freqData);
    return this.freqData;
  }

  /* ------------------------------------------------------------------------
     Dual-deck helpers (crossfade)
     ------------------------------------------------------------------------ */

  /**
   * Prepare the silent deck for an incoming crossfade and make it active.
   * The outgoing deck keeps playing at full gain until `startCrossfade` ramps
   * it down. The returned element still has fade gain 0.
   */
  activateInactive() {
    this.cancelCrossfade();
    const outgoing = this.activeDeck;
    this.active = 1 - this.active;
    const incoming = this.activeDeck;
    // Mark the transition as pending so applyGain() leaves the fade gains alone.
    this.crossfading = true;

    if (this.ctx && incoming.fadeGain && outgoing.fadeGain) {
      const now = this.ctx.currentTime;
      incoming.fadeGain.gain.cancelScheduledValues(now);
      incoming.fadeGain.gain.setValueAtTime(0, now);
      outgoing.fadeGain.gain.cancelScheduledValues(now);
      outgoing.fadeGain.gain.setValueAtTime(1, now);
      for (const deck of this.decks) deck.el.volume = 1;
    } else {
      const target = this.masterTarget();
      for (const deck of this.decks) {
        deck.el.volume = deck === incoming ? 0 : target;
      }
    }
    return incoming.el;
  }

  /**
   * Ramp the incoming (active) deck 0→1 and the outgoing deck 1→0 over
   * `seconds`, then stop and unload the outgoing deck. Without Web Audio the
   * switch happens immediately.
   */
  startCrossfade(seconds) {
    const duration = Math.max(0.1, Number(seconds) || 0);
    const incoming = this.activeDeck;
    const outgoing = this.inactiveDeck;

    if (!this.ctx || !incoming.fadeGain || !outgoing.fadeGain) {
      this.crossfading = false;
      this.stopDeck(outgoing);
      this.applyGain();
      return;
    }

    const now = this.ctx.currentTime;
    const end = now + duration;
    const inGain = incoming.fadeGain.gain;
    const outGain = outgoing.fadeGain.gain;
    inGain.cancelScheduledValues(now);
    inGain.setValueAtTime(0, now);
    inGain.linearRampToValueAtTime(1, end);
    outGain.cancelScheduledValues(now);
    outGain.setValueAtTime(1, now);
    outGain.linearRampToValueAtTime(0, end);
    for (const deck of this.decks) deck.el.volume = 1;

    this.crossfading = true;
    window.clearTimeout(this.crossfadeTimer);
    this.crossfadeTimer = window.setTimeout(
      () => this.finishCrossfade(),
      Math.round(duration * 1000) + 60,
    );
  }

  /** Complete a running crossfade: the old deck is silenced and unloaded. */
  finishCrossfade() {
    window.clearTimeout(this.crossfadeTimer);
    this.crossfadeTimer = 0;
    if (!this.crossfading) return;
    this.crossfading = false;

    const incoming = this.activeDeck;
    const outgoing = this.inactiveDeck;
    if (this.ctx && incoming.fadeGain && outgoing.fadeGain) {
      const now = this.ctx.currentTime;
      incoming.fadeGain.gain.cancelScheduledValues(now);
      incoming.fadeGain.gain.setValueAtTime(1, now);
      outgoing.fadeGain.gain.cancelScheduledValues(now);
      outgoing.fadeGain.gain.setValueAtTime(0, now);
    }
    this.stopDeck(outgoing);
    if (!this.ctx) this.applyGain();
  }

  /**
   * Abort a running/pending crossfade: the incoming (active) deck jumps to
   * full gain and the outgoing deck is stopped right away.
   */
  cancelCrossfade() {
    if (!this.crossfading) return;
    this.crossfading = false;
    window.clearTimeout(this.crossfadeTimer);
    this.crossfadeTimer = 0;

    const incoming = this.activeDeck;
    const outgoing = this.inactiveDeck;
    if (this.ctx && incoming.fadeGain && outgoing.fadeGain) {
      const now = this.ctx.currentTime;
      incoming.fadeGain.gain.cancelScheduledValues(now);
      incoming.fadeGain.gain.setValueAtTime(1, now);
      outgoing.fadeGain.gain.cancelScheduledValues(now);
      outgoing.fadeGain.gain.setValueAtTime(0, now);
    }
    this.stopDeck(outgoing);
    if (!this.ctx) this.applyGain();
  }

  /** Pause and unload one deck (clears its source so file handles are freed). */
  stopDeck(deck) {
    const el = deck.el;
    try {
      el.pause();
    } catch {
      /* ignore */
    }
    el.removeAttribute("src");
    el.dataset.trackId = "";
    try {
      el.load();
    } catch {
      /* ignore */
    }
    if (this.ctx && deck.fadeGain) {
      const now = this.ctx.currentTime;
      deck.fadeGain.gain.cancelScheduledValues(now);
      deck.fadeGain.gain.setValueAtTime(deck === this.activeDeck ? 1 : 0, now);
    } else {
      el.volume = deck === this.activeDeck ? this.masterTarget() : 0;
    }
  }

  /** Stop and unload both decks (used when the library / playback resets). */
  stopAll() {
    this.crossfading = false;
    window.clearTimeout(this.crossfadeTimer);
    this.crossfadeTimer = 0;
    for (const deck of this.decks) {
      this.stopDeck(deck);
    }
    if (this.ctx && !this.crossfading) {
      const now = this.ctx.currentTime;
      for (const deck of this.decks) {
        if (!deck.fadeGain) continue;
        deck.fadeGain.gain.cancelScheduledValues(now);
        deck.fadeGain.gain.setValueAtTime(deck === this.activeDeck ? 1 : 0, now);
      }
    }
  }

  /**
   * Pause and unload every deck currently holding `trackId` (a track id is
   * the absolute file path). Used before deleting or rewriting a file so
   * Windows does not keep it locked. Returns true when a deck was released.
   */
  releaseTrack(trackId) {
    if (!trackId) return false;
    let released = false;
    for (const deck of this.decks) {
      if (deck.el.dataset.trackId !== trackId) continue;
      const el = deck.el;
      try {
        el.pause();
      } catch {
        /* ignore */
      }
      el.removeAttribute("src");
      el.dataset.trackId = "";
      try {
        el.load();
      } catch {
        /* ignore */
      }
      released = true;
    }
    if (released && !this.ctx) this.applyGain();
    return released;
  }
}
