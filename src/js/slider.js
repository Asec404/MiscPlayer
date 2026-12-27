// Generic accessible slider built on pointer events.
//
// Markup contract:
//   <div class="slider [slider--vertical]" tabindex="0" role="slider">
//     <div class="slider__track"><div class="slider__fill"></div></div>
//     <div class="slider__thumb"></div>
//   </div>
//
// The slider is fully controlled: it never stores application state itself.
// `onInput(fraction)` fires continuously while dragging / on key presses and
// `onCommit(fraction)` fires once the gesture finishes. Callers update the
// visual position through `set(fraction)`.

export function attachSlider(element, options = {}) {
  const {
    orientation = "horizontal",
    step = 0.05,
    onStart,
    onInput,
    onCommit,
  } = options;

  const vertical = orientation === "vertical";
  let dragging = false;
  let current = 0;

  const clamp01 = (value) => Math.min(1, Math.max(0, value));

  const set = (value, ariaText) => {
    current = clamp01(Number.isFinite(value) ? value : 0);
    element.style.setProperty("--value", current.toFixed(5));
    element.setAttribute("aria-valuenow", String(Math.round(current * 100)));
    if (ariaText !== undefined) element.setAttribute("aria-valuetext", ariaText);
  };

  const fractionFromPointer = (event) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return current;
    const raw = vertical
      ? 1 - (event.clientY - rect.top) / rect.height
      : (event.clientX - rect.left) / rect.width;
    return clamp01(raw);
  };

  const emit = (fraction) => {
    set(fraction);
    onInput?.(current);
  };

  element.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    element.classList.add("is-dragging");
    try {
      element.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    element.focus({ preventScroll: true });
    onStart?.();
    emit(fractionFromPointer(event));
  });

  element.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    emit(fractionFromPointer(event));
  });

  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    element.classList.remove("is-dragging");
    try {
      element.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    onCommit?.(current);
  };

  element.addEventListener("pointerup", finish);
  element.addEventListener("pointercancel", finish);
  element.addEventListener("lostpointercapture", () => {
    if (!dragging) return;
    dragging = false;
    element.classList.remove("is-dragging");
    onCommit?.(current);
  });

  element.addEventListener("keydown", (event) => {
    const stepSize = typeof step === "function" ? step() : step;
    let next = null;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowUp":
        next = current + stepSize;
        break;
      case "ArrowLeft":
      case "ArrowDown":
        next = current - stepSize;
        break;
      case "PageUp":
        next = current + 0.1;
        break;
      case "PageDown":
        next = current - 0.1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = 1;
        break;
      default:
        return;
    }
    // Keep arrow keys from reaching the global player shortcuts while a
    // slider is focused.
    event.preventDefault();
    event.stopPropagation();
    const target = clamp01(next);
    onStart?.();
    emit(target);
    onCommit?.(target);
  });

  // Expose the handle on the element itself so DOM-only helpers (ui.js) can
  // update sliders without importing the attach logic.
  const handle = { set, get: () => current };
  element.__slider = handle;
  return handle;
}

/**
 * Update a slider previously initialised with `attachSlider(element, ...)`.
 * Safe to call on an element that has not been attached yet.
 */
export function setSlider(element, value, ariaText) {
  element?.__slider?.set(value, ariaText);
}
