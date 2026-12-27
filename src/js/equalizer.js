// Equalizer popover: preset chips + five vertical sliders.
//
// This module only renders controls and reports user intent through
// callbacks; the application state (config.eqBands / config.eqPreset) and
// the audio engine are owned by main.js.

import { EQ_BANDS, EQ_MAX_DB, EQ_MIN_DB, EQ_PRESETS } from "./engine.js";
import { attachSlider } from "./slider.js";

const RANGE = EQ_MAX_DB - EQ_MIN_DB;

function formatDb(db) {
  const rounded = Math.round(db * 10) / 10;
  if (rounded === 0) return "0.0 дБ";
  const sign = rounded > 0 ? "+" : "−";
  return `${sign}${Math.abs(rounded).toFixed(1)} дБ`;
}

export class EqualizerUI {
  constructor({
    panel,
    presetsEl,
    bandsEl,
    presetLabelEl,
    resetBtn,
    onBandInput,
    onBandCommit,
    onPreset,
  }) {
    this.panel = panel;
    this.presetsEl = presetsEl;
    this.bandsEl = bandsEl;
    this.presetLabelEl = presetLabelEl;
    this.resetBtn = resetBtn;
    this.onBandInput = onBandInput;
    this.onBandCommit = onBandCommit;
    this.onPreset = onPreset;

    this.isOpen = false;
    this.sliders = [];
    this.valueLabels = [];
    this.presetButtons = new Map();

    this.buildPresets();
    this.buildBands();

    this.resetBtn.addEventListener("click", () => this.onPreset?.("Flat"));
  }

  buildPresets() {
    this.presetsEl.innerHTML = "";
    for (const name of Object.keys(EQ_PRESETS)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "eq-preset";
      button.dataset.preset = name;
      button.textContent = name;
      button.addEventListener("click", () => this.onPreset?.(name));
      this.presetButtons.set(name, button);
      this.presetsEl.appendChild(button);
    }
  }

  buildBands() {
    this.bandsEl.innerHTML = "";
    this.sliders = [];
    this.valueLabels = [];

    EQ_BANDS.forEach((band, index) => {
      const wrapper = document.createElement("div");
      wrapper.className = "eq-band";

      const value = document.createElement("span");
      value.className = "eq-band__value";
      value.textContent = formatDb(0);

      const slider = document.createElement("div");
      slider.className = "slider slider--vertical";
      slider.tabIndex = 0;
      slider.setAttribute("role", "slider");
      slider.setAttribute("aria-orientation", "vertical");
      slider.setAttribute("aria-label", `Эквалайзер: ${band.label}`);
      slider.setAttribute("aria-valuemin", String(EQ_MIN_DB));
      slider.setAttribute("aria-valuemax", String(EQ_MAX_DB));
      slider.innerHTML =
        '<div class="slider__track"><div class="slider__fill"></div></div><div class="slider__thumb"></div>';

      const label = document.createElement("span");
      label.className = "eq-band__label";
      label.textContent = band.label;

      wrapper.append(value, slider, label);
      this.bandsEl.appendChild(wrapper);

      const handle = attachSlider(slider, {
        orientation: "vertical",
        // One keyboard press = 0.5 dB.
        step: 0.5 / RANGE,
        onInput: (fraction) => {
          const db = EQ_MIN_DB + fraction * RANGE;
          const text = formatDb(db);
          value.textContent = text;
          slider.setAttribute("aria-valuetext", text);
          this.onBandInput?.(index, db);
        },
        onCommit: (fraction) => {
          const db = EQ_MIN_DB + fraction * RANGE;
          this.onBandCommit?.(index, db);
        },
      });

      this.sliders.push(handle);
      this.valueLabels.push(value);
    });
  }

  /** Update the chips + header label without touching slider positions. */
  setPresetState(preset) {
    for (const [name, button] of this.presetButtons) {
      button.classList.toggle("is-active", name === preset);
    }
    this.presetLabelEl.textContent = preset === "custom" ? "Пользовательский" : preset;
  }

  /** Reflect the given dB values and preset name in the panel. */
  setValues(bands, preset) {
    for (let i = 0; i < EQ_BANDS.length; i++) {
      const raw = Array.isArray(bands) ? Number(bands[i]) : 0;
      const db = Math.min(EQ_MAX_DB, Math.max(EQ_MIN_DB, Number.isFinite(raw) ? raw : 0));
      const fraction = (db - EQ_MIN_DB) / RANGE;
      const text = formatDb(db);
      if (this.sliders[i]) this.sliders[i].set(fraction, text);
      if (this.valueLabels[i]) this.valueLabels[i].textContent = text;
    }
    this.setPresetState(preset);
  }

  open() {
    if (this.isOpen) return;
    this.isOpen = true;
    this.panel.hidden = false;
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.panel.hidden = true;
  }
}
