// Listening history statistics: pure computation and HTML rendering helpers.
//
// No DOM access and no application state: main.js passes the history entries
// returned by the backend and injects the resulting markup into the stats
// panel.

import { icon } from "./icons.js";
import {
  escapeHtml,
  formatTime,
  formatTotalDuration,
  pluralRu,
} from "./utils.js";

const DAY_MS = 86400000;

/** Selectable period chips in the statistics panel. */
export const STATS_PERIODS = [
  { id: "7", label: "7 дней", days: 7 },
  { id: "30", label: "30 дней", days: 30 },
  { id: "all", label: "Всё время", days: null },
];

const WEEKDAYS_SHORT = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS_GENITIVE = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
];

function startOfDay(ts) {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayKey(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function periodConfig(period) {
  return STATS_PERIODS.find((item) => item.id === period) || STATS_PERIODS[1];
}

/** Entries inside the selected period (by start time). */
export function filterEntries(entries, period, now = Date.now()) {
  const list = Array.isArray(entries) ? entries : [];
  const config = periodConfig(period);
  if (!config.days) return list.slice();
  const cutoff = startOfDay(now) - (config.days - 1) * DAY_MS;
  return list.filter((entry) => Number(entry.startedAt) >= cutoff);
}

function formatListened(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 мин";
  if (seconds < 60) return "<1 мин";
  return formatTotalDuration(seconds);
}

function formatDayTitle(ts, now = Date.now()) {
  const day = startOfDay(ts);
  const today = startOfDay(now);
  if (day === today) return "Сегодня";
  if (day === today - DAY_MS) return "Вчера";
  const date = new Date(ts);
  const year = date.getFullYear() !== new Date(now).getFullYear() ? ` ${date.getFullYear()}` : "";
  return `${date.getDate()} ${MONTHS_GENITIVE[date.getMonth()]}${year}`;
}

function formatClock(ts) {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function playsLabel(count) {
  return `${count} ${pluralRu(count, "раз", "раза", "раз")}`;
}

function artistKey(artist) {
  const value = String(artist || "").trim().toLowerCase();
  return value || "неизвестный исполнитель";
}

function artistLabel(artist) {
  const value = String(artist || "").trim();
  return value || "Неизвестный исполнитель";
}

/**
 * Aggregate history entries for the overview tab.
 * Returns totals, the daily activity series, top tracks and top artists.
 */
export function computeStats(entries, period, now = Date.now()) {
  const config = periodConfig(period);
  const filtered = filterEntries(entries, period, now);

  let totalSeconds = 0;
  let completed = 0;
  const trackMap = new Map();
  const artistMap = new Map();
  const trackIds = new Set();
  let earliest = now;

  for (const entry of filtered) {
    const listened = Number.isFinite(entry.listened) ? Math.max(0, entry.listened) : 0;
    const startedAt = Number(entry.startedAt) || now;
    totalSeconds += listened;
    if (entry.completed) completed += 1;
    earliest = Math.min(earliest, startedAt);

    const trackId = String(entry.trackId || entry.title || "");
    trackIds.add(trackId);
    const track = trackMap.get(trackId) || {
      trackId,
      title: entry.title || "Без названия",
      artist: artistLabel(entry.artist),
      plays: 0,
      seconds: 0,
    };
    track.plays += 1;
    track.seconds += listened;
    trackMap.set(trackId, track);

    const key = artistKey(entry.artist);
    const artist = artistMap.get(key) || {
      artist: artistLabel(entry.artist),
      plays: 0,
      seconds: 0,
    };
    artist.plays += 1;
    artist.seconds += listened;
    artistMap.set(key, artist);
  }

  const topTracks = [...trackMap.values()]
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.title.localeCompare(b.title, "ru"))
    .slice(0, 5);
  const topArtists = [...artistMap.values()]
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.artist.localeCompare(b.artist, "ru"))
    .slice(0, 5);

  // Daily activity series: 7/30 days for fixed periods; for "all time" show
  // up to 30 days ending today (or the full span when it is shorter).
  const today = startOfDay(now);
  let dayCount = config.days || 30;
  if (!config.days && filtered.length > 0) {
    const span = Math.floor((today - startOfDay(earliest)) / DAY_MS) + 1;
    dayCount = Math.min(30, Math.max(7, span));
  }
  const days = [];
  const dayIndex = new Map();
  for (let offset = dayCount - 1; offset >= 0; offset--) {
    const ts = today - offset * DAY_MS;
    dayIndex.set(dayKey(ts), days.length);
    days.push({ ts, seconds: 0, plays: 0 });
  }
  for (const entry of filtered) {
    const index = dayIndex.get(dayKey(Number(entry.startedAt) || now));
    if (index == null) continue;
    days[index].seconds += Number.isFinite(entry.listened) ? Math.max(0, entry.listened) : 0;
    days[index].plays += 1;
  }
  const maxSeconds = Math.max(1, ...days.map((day) => day.seconds));

  return {
    period: config.id,
    days: config.days,
    entries: filtered,
    totalSeconds,
    plays: filtered.length,
    completed,
    uniqueTracks: trackIds.size,
    uniqueArtists: artistMap.size,
    topTracks,
    topArtists,
    activity: days,
    maxSeconds,
  };
}

function coverTemplate(track) {
  if (track?.cover) {
    return `<span class="stats-top__cover"><img src="${track.cover}" alt="" loading="lazy" draggable="false" /></span>`;
  }
  return `<span class="stats-top__cover"><span class="cover-fallback">${icon("note")}</span></span>`;
}

/** Overview tab markup: stat cards, activity chart and top lists. */
export function renderOverview(stats, { libraryById = new Map(), now = Date.now() } = {}) {
  if (stats.plays === 0) {
    return renderEmptyState({
      title: "Пока нет данных за этот период",
      text: "Послушайте несколько треков — здесь появятся карточки со статистикой, график активности и топ исполнителей.",
    });
  }

  const topArtist = stats.topArtists[0];
  const cards = [
    {
      icon: "clock",
      value: formatListened(stats.totalSeconds),
      label: "Прослушано",
    },
    {
      icon: "play",
      value: String(stats.plays),
      label: "Воспроизведений",
      sub: `Полностью: ${stats.completed}`,
    },
    {
      icon: "note",
      value: String(stats.uniqueTracks),
      label: "Уникальных треков",
      sub: `Исполнителей: ${stats.uniqueArtists}`,
    },
    {
      icon: "heart",
      value: topArtist ? topArtist.artist : "—",
      label: "Любимый исполнитель",
      sub: topArtist ? playsLabel(topArtist.plays) : "",
      compact: true,
    },
  ];

  const cardsHtml = cards
    .map(
      (card) => `<div class="stats-card">
        <span class="stats-card__icon">${icon(card.icon)}</span>
        <div class="stats-card__value${card.compact ? " stats-card__value--text" : ""}" title="${escapeHtml(card.value)}">${escapeHtml(card.value)}</div>
        <div class="stats-card__label">${escapeHtml(card.label)}</div>
        ${card.sub ? `<div class="stats-card__sub">${escapeHtml(card.sub)}</div>` : ""}
      </div>`,
    )
    .join("");

  const barCount = stats.activity.length;
  const today = startOfDay(now);
  const barsHtml = stats.activity
    .map((day, index) => {
      const ratio = day.seconds > 0 ? Math.max(0.06, day.seconds / stats.maxSeconds) : 0;
      const isToday = startOfDay(day.ts) === today;
      const title = `${formatDayTitle(day.ts, now)} · ${formatListened(day.seconds)} · ${playsLabel(day.plays)}`;
      let label = "";
      if (barCount <= 7) {
        label = WEEKDAYS_SHORT[new Date(day.ts).getDay()];
      } else if (index === barCount - 1) {
        label = "сегодня";
      } else if (index % 5 === 0) {
        label = String(new Date(day.ts).getDate());
      }
      return `<div class="stats-chart__col${isToday ? " is-today" : ""}" title="${escapeHtml(title)}">
        <div class="stats-chart__track">
          <div class="stats-chart__bar" style="height: ${(ratio * 100).toFixed(1)}%"></div>
        </div>
        <span class="stats-chart__label">${escapeHtml(label)}</span>
      </div>`;
    })
    .join("");

  const periodText = stats.days ? `за ${stats.days} ${pluralRu(stats.days, "день", "дня", "дней")}` : "за всё время";

  const maxTrackPlays = Math.max(1, ...stats.topTracks.map((track) => track.plays));
  const topTracksHtml = stats.topTracks
    .map((item, index) => {
      const libraryTrack = libraryById.get(item.trackId);
      const playable = Boolean(libraryTrack);
      const tag = playable ? "button" : "div";
      const attrs = playable
        ? ` type="button" data-stats-play="${escapeHtml(item.trackId)}" title="Воспроизвести «${escapeHtml(item.title)}»"`
        : "";
      return `<${tag} class="stats-top__row${playable ? " is-playable" : ""}"${attrs}>
        <span class="stats-top__rank">${index + 1}</span>
        ${coverTemplate(libraryTrack)}
        <span class="stats-top__text">
          <span class="stats-top__title">${escapeHtml(item.title)}</span>
          <span class="stats-top__artist">${escapeHtml(item.artist)}</span>
        </span>
        <span class="stats-top__meta">
          <span class="stats-top__plays">${playsLabel(item.plays)}</span>
          <span class="stats-top__time">${formatListened(item.seconds)}</span>
        </span>
        <span class="stats-top__bar" style="--ratio: ${(item.plays / maxTrackPlays).toFixed(3)}"></span>
      </${tag}>`;
    })
    .join("");

  const maxArtistPlays = Math.max(1, ...stats.topArtists.map((artist) => artist.plays));
  const topArtistsHtml = stats.topArtists
    .map(
      (item, index) => `<div class="stats-artist">
        <span class="stats-artist__rank">${index + 1}</span>
        <span class="stats-artist__body">
          <span class="stats-artist__name" title="${escapeHtml(item.artist)}">${escapeHtml(item.artist)}</span>
          <span class="stats-artist__track"><span class="stats-artist__fill" style="width: ${((item.plays / maxArtistPlays) * 100).toFixed(1)}%"></span></span>
        </span>
        <span class="stats-artist__meta">${playsLabel(item.plays)} · ${formatListened(item.seconds)}</span>
      </div>`,
    )
    .join("");

  return `
    <div class="stats-cards">${cardsHtml}</div>
    <section class="stats-section">
      <div class="stats-section__head">
        <h3 class="stats-section__title">Активность</h3>
        <span class="stats-section__hint">${periodText}</span>
      </div>
      <div class="stats-chart" style="--bars: ${barCount}">${barsHtml}</div>
    </section>
    <div class="stats-columns">
      <section class="stats-section">
        <div class="stats-section__head">
          <h3 class="stats-section__title">Топ треков</h3>
          <span class="stats-section__hint">${stats.topTracks.length > 0 ? "по числу прослушиваний" : ""}</span>
        </div>
        <div class="stats-top">${topTracksHtml}</div>
      </section>
      <section class="stats-section">
        <div class="stats-section__head">
          <h3 class="stats-section__title">Топ исполнителей</h3>
          <span class="stats-section__hint">${stats.topArtists.length > 0 ? "по числу прослушиваний" : ""}</span>
        </div>
        <div class="stats-artists">${topArtistsHtml}</div>
      </section>
    </div>`;
}

/** History tab markup: sessions grouped by day, newest first. */
export function renderHistory(entries, period, { now = Date.now() } = {}) {
  const filtered = filterEntries(entries, period, now).slice();
  if (filtered.length === 0) {
    return renderEmptyState({
      title: "История пока пуста",
      text: "Начните слушать музыку — здесь появится список прослушиваний по дням с временем и длительностью.",
    });
  }

  filtered.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));

  const groups = [];
  const groupByKey = new Map();
  for (const entry of filtered) {
    const startedAt = Number(entry.startedAt) || now;
    const key = dayKey(startedAt);
    let group = groupByKey.get(key);
    if (!group) {
      group = { ts: startedAt, entries: [], seconds: 0 };
      groupByKey.set(key, group);
      groups.push(group);
    }
    group.entries.push(entry);
    group.seconds += Number.isFinite(entry.listened) ? Math.max(0, entry.listened) : 0;
  }

  const groupsHtml = groups
    .map((group) => {
      const rows = group.entries
        .map((entry) => {
          const listened = Number.isFinite(entry.listened) ? Math.max(0, entry.listened) : 0;
          const duration = Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : 0;
          const listenedText = duration > 0 ? `${formatTime(listened)} / ${formatTime(duration)}` : formatTime(listened);
          return `<div class="stats-history__row${entry.completed ? " is-completed" : ""}">
            <span class="stats-history__time">${formatClock(Number(entry.startedAt) || now)}</span>
            <span class="stats-history__main">
              <span class="stats-history__title" title="${escapeHtml(entry.title || "Без названия")}">${escapeHtml(entry.title || "Без названия")}</span>
              <span class="stats-history__artist" title="${escapeHtml(artistLabel(entry.artist))}">${escapeHtml(artistLabel(entry.artist))}</span>
            </span>
            <span class="stats-history__listened">${listenedText}</span>
            <span class="stats-history__state" title="${entry.completed ? "Прослушан полностью" : "Прослушан частично"}">${entry.completed ? icon("check") : ""}</span>
          </div>`;
        })
        .join("");

      const meta = `${group.entries.length} ${pluralRu(group.entries.length, "прослушивание", "прослушивания", "прослушиваний")} · ${formatListened(group.seconds)}`;
      return `<section class="stats-day">
        <div class="stats-day__head">
          <span class="stats-day__title">${escapeHtml(formatDayTitle(group.ts, now))}</span>
          <span class="stats-day__meta">${meta}</span>
        </div>
        <div class="stats-day__list">${rows}</div>
      </section>`;
    })
    .join("");

  return `<div class="stats-history">${groupsHtml}</div>`;
}

function renderEmptyState({ title, text }) {
  return `<div class="stats-empty">
    <span class="stats-empty__art">${icon("chart")}</span>
    <div class="stats-empty__title">${escapeHtml(title)}</div>
    <div class="stats-empty__text">${escapeHtml(text)}</div>
  </div>`;
}
