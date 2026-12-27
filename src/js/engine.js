// Web Audio engine.
//
// Signal chain (built lazily on the first playback gesture):
//
//   <audio> → MediaElementSource → BiquadFilter(60Hz lowshelf)
//           → BiquadFilter(230Hz peaking) → BiquadFilter(910Hz peaking)
//           → BiquadFilter(3.6kHz peaking) → BiquadFilter(14kHz highshelf)
//           → AnalyserNode → GainNode → destination
//
// The <audio> element itself stays at volume 1 once the graph exists: volume
// and mute are applied on the GainNode with a short smoothing ramp.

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
  constructor(audio) {
    this.audio = audio;
    this.audio.volume = 1;

    this.ctx = null;
    this.source = null;
    this.filters = [];
    this.analyser = null;
    this.gain = null;
    this.freqData = null;

    this.volume = 0.8;
    this.muted = false;
    /** Linear volume multiplier from ReplayGain (1 = no normalisation). */
    this.normalization = 1;
    this.bandValues = [0, 0, 0, 0, 0];
  }

  /**
   * Create the Web Audio graph exactly once. Safe to call repeatedly.
   * Throws if Web Audio itself is unavailable (callers fall back to the
   * plain <audio> element).
   */
  ensureGraph() {
    if (this.ctx) return;

    let ctx = null;
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio API недоступен");
      ctx = new Ctor();

      const source = ctx.createMediaElementSource(this.audio);

      let node = source;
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
      gain.gain.value = this.muted ? 0 : this.volume * this.normalization;
      analyser.connect(gain);
      gain.connect(ctx.destination);

      this.ctx = ctx;
      this.source = source;
      this.filters = filters;
      this.analyser = analyser;
      this.gain = gain;
      this.freqData = new Uint8Array(analyser.frequencyBinCount);

      // Volume is now handled by the GainNode, not by the media element.
      this.audio.volume = 1;
    } catch (err) {
      if (ctx) {
        try {
          ctx.close();
        } catch {
          /* ignore */
        }
      }
      this.ctx = null;
      this.source = null;
      this.filters = [];
      this.analyser = null;
      this.gain = null;
      this.freqData = null;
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

  /** Push the current volume/mute/normalisation state to the GainNode (or element fallback). */
  applyGain() {
    const target = this.muted ? 0 : this.volume * this.normalization;
    if (this.gain && this.ctx) {
      const now = this.ctx.currentTime;
      this.gain.gain.cancelScheduledValues(now);
      this.gain.gain.setTargetAtTime(target, now, 0.018);
      this.audio.volume = 1;
    } else {
      // Graph not built yet (or failed): keep the element as the gain stage.
      this.audio.volume = target;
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
}
