// Lightweight spectrum visualizer drawn on a small <canvas>.
//
// The requestAnimationFrame loop runs ONLY while all of these are true:
//   • the player is actually playing,
//   • the document is visible and the window has focus,
//   • the canvas is laid out (it is hidden in compact mode).
// Otherwise the loop is cancelled and a single static idle frame is drawn.

const ACCENTS = {
  emerald: { top: "#5cf08f", bottom: "#0e8a45" },
  violet: { top: "#c4b5fd", bottom: "#7c3aed" },
  amber: { top: "#fde68a", bottom: "#d97706" },
  ice: { top: "#7dd3fc", bottom: "#0284c7" },
};

export class Visualizer {
  constructor(canvas, engine) {
    this.canvas = canvas;
    this.engine = engine;
    this.ctx = canvas.getContext("2d");

    this.accent = "emerald";
    this.bars = 26;
    this.levels = new Float32Array(this.bars);

    this.raf = 0;
    this.playing = false;
    this.visible = false;
    this.width = 0;
    this.height = 0;

    this.measure();
    if (this.visible) this.drawIdle();

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.measure();
        if (this.raf) return;
        if (this.visible) this.drawIdle();
      });
      this.resizeObserver.observe(canvas);
    }

    document.addEventListener("visibilitychange", () => this.sync());
    window.addEventListener("focus", () => this.sync());
    window.addEventListener("blur", () => this.sync());
  }

  /** Sync the backing store with the CSS box of the canvas. */
  measure() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) {
      this.visible = false;
      return;
    }
    this.visible = true;
    this.width = rect.width;
    this.height = rect.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(rect.width * dpr);
    const pixelHeight = Math.round(rect.height * dpr);
    if (this.canvas.width !== pixelWidth) this.canvas.width = pixelWidth;
    if (this.canvas.height !== pixelHeight) this.canvas.height = pixelHeight;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  setAccent(accent) {
    this.accent = ACCENTS[accent] ? accent : "emerald";
    if (!this.raf && this.visible) this.drawIdle();
  }

  setPlaying(playing) {
    this.playing = Boolean(playing);
    if (this.playing) this.measure();
    this.sync();
  }

  /** Re-measure after layout changes (e.g. leaving compact mode). */
  refresh() {
    this.measure();
    this.sync();
  }

  shouldAnimate() {
    if (!this.playing || !this.visible) return false;
    if (document.hidden) return false;
    return document.hasFocus();
  }

  /** Start or stop the animation loop depending on activity and focus. */
  sync() {
    const run = this.shouldAnimate();
    if (run) {
      if (!this.raf) this.raf = requestAnimationFrame(this.tick);
      return;
    }
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.levels.fill(0);
    if (this.visible) this.drawIdle();
  }

  tick = () => {
    if (!this.shouldAnimate()) {
      this.raf = 0;
      this.levels.fill(0);
      if (this.visible) this.drawIdle();
      return;
    }
    this.raf = requestAnimationFrame(this.tick);
    this.draw();
  };

  /** Static frame shown while paused / unfocused: a calm flat equalizer line. */
  drawIdle() {
    const { ctx, width: w, height: h, bars } = this;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    ctx.globalAlpha = 1;
    const gap = 2;
    const barWidth = (w - gap * (bars - 1)) / bars;
    const barHeight = Math.min(3, h);
    ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
    for (let i = 0; i < bars; i++) {
      const x = i * (barWidth + gap);
      const y = h - barHeight;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barHeight, barHeight / 2);
      ctx.fill();
    }
  }

  draw() {
    const { ctx, width: w, height: h, bars } = this;
    if (!w || !h) return;

    ctx.clearRect(0, 0, w, h);
    const colors = ACCENTS[this.accent] || ACCENTS.emerald;
    const gradient = ctx.createLinearGradient(0, 0, 0, h);
    gradient.addColorStop(0, colors.top);
    gradient.addColorStop(1, colors.bottom);
    ctx.fillStyle = gradient;

    const data = this.engine.getFrequencyData();
    const usableBins = data ? Math.min(data.length - 1, 96) : 0;

    const gap = 2;
    const barWidth = (w - gap * (bars - 1)) / bars;

    for (let i = 0; i < bars; i++) {
      let target = 0;
      if (data && usableBins > 0) {
        // Map bars to logarithmically spaced bins so bass and mids get detail.
        const start = Math.floor(Math.pow(i / bars, 1.55) * usableBins);
        const end = Math.max(start + 1, Math.floor(Math.pow((i + 1) / bars, 1.55) * usableBins));
        let sum = 0;
        let count = 0;
        for (let bin = start; bin < Math.min(end, data.length); bin++) {
          sum += data[bin];
          count++;
        }
        const average = count ? sum / count / 255 : 0;
        // Gentle tilt toward treble, which usually carries less energy.
        const tilt = 0.72 + (i / Math.max(1, bars - 1)) * 0.55;
        target = Math.min(1, Math.pow(average * tilt, 0.85));
      }

      // Fast attack, slower exponential release.
      const previous = this.levels[i];
      const level = target > previous ? previous + (target - previous) * 0.55 : previous * 0.86;
      this.levels[i] = level;

      const barHeight = Math.max(2, level * h);
      const x = i * (barWidth + gap);
      const y = h - barHeight;
      const radius = Math.min(barWidth / 2, barHeight / 2);
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barHeight, radius);
      ctx.fill();
    }
  }
}
