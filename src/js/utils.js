// Small pure helpers shared by the rest of the frontend.

/** Format seconds as `m:ss` (or `h:mm:ss` for long tracks). */
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(secs)}`;
  return `${minutes}:${pad(secs)}`;
}

/** Format a total duration as "1 ч 23 мин" / "42 мин" / "0 мин". */
export function formatTotalDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 мин";
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours > 0) return `${hours} ч ${rest} мин`;
  return `${minutes} мин`;
}

/** Escape text before interpolating it into an HTML template string. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

/** Lowercase, strip diacritics (й → и, ё → е) and collapse whitespace. */
export function normalizeText(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Last path segment for both Windows and POSIX separators. */
export function basename(path) {
  if (!path) return "";
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(path);
}

/** Russian plural form for a count: pluralRu(3, "трек", "трека", "треков"). */
export function pluralRu(count, one, few, many) {
  const n10 = Math.abs(count) % 10;
  const n100 = Math.abs(count) % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

/** "5 треков" */
export function tracksLabel(count) {
  return `${count} ${pluralRu(count, "трек", "трека", "треков")}`;
}

/** Simple trailing debounce. */
export function debounce(fn, wait) {
  let timer = 0;
  const debounced = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      fn(...args);
    }, wait);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = 0;
  };
  return debounced;
}
