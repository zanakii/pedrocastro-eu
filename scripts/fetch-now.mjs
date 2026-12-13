#!/usr/bin/env node
// Fetches recent listening (ListenBrainz), reading (Goodreads), watching
// (Letterboxd) and series (Simkl) and writes two files:
//   src/data/now.json   - the single latest item per type (the *Now* section)
//   src/data/media.json - up to 5 per type within 3 months (the /before/ timeline)
//
// Designed to be run by a scheduled GitHub Action; on per-source failure it
// preserves the previous value rather than blanking the site.
//
// Required env (set as repo secrets in CI, or in a local .env for testing):
//   LISTENBRAINZ_USERNAME - your listenbrainz.org/user/<username> handle (no key:
//                           public listens are readable without a token)
//   GOODREADS_USER_ID   - numeric portion of your goodreads.com/user/show/<id> URL
//   LETTERBOXD_USERNAME - your letterboxd.com/<username> handle
//   SIMKL_CLIENT_ID     - Simkl API app client id (https://simkl.com/settings/developer/)
//   SIMKL_REFRESH_TOKEN - from `node --env-file=.env scripts/simkl-token.mjs`
//
// Any missing key just disables that source.
//
// Series are the exception to "every run": Simkl asks apps not to poll on a
// timer, so it's only called when SIMKL_REFRESH=1, which the workflow sets on
// manual runs alone. Every other run carries the last series snapshot forward.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, '..', 'src', 'data');
const NOW_PATH = resolve(DATA_DIR, 'now.json');
const MEDIA_PATH = resolve(DATA_DIR, 'media.json');

const MEDIA_LIMIT = 5; // items kept per type in the timeline
const MEDIA_MAX_AGE_MONTHS = 3; // older items are dropped from the timeline
const ALBUM_MIN_TRACKS = 3; // distinct tracks before an album collapses into one row

// The cutoff date: calendar months back from today, so "3 months ago" tracks
// the calendar (Mar 28 stays in-window on Jun 26) rather than a fixed 90 days.
function windowStart() {
  const d = new Date();
  d.setMonth(d.getMonth() - MEDIA_MAX_AGE_MONTHS);
  return d.getTime();
}

// True when `iso` is a real date within the window. Undated items (null) are
// out — except now-playing music, handled separately at its call site.
function withinWindow(iso) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) && t >= windowStart();
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// ListenBrainz — recent listening
// ---------------------------------------------------------------------------
//
// Last.fm made its whole API Pro-only around 24 November 2026, so listening
// moved here: MetaBrainz's open scrobble store, whose public listens need no
// key. Its API rules ask for a User-Agent naming the app and a contact URL.

const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1/';
const LISTENBRAINZ_UA = 'pedrocastro.eu-now/1.0 ( https://pedrocastro.eu )';

// Most listens are matched to MusicBrainz. Links and art come from that match;
// an unmatched listen keeps its names but goes without both, rather than
// pointing somewhere that has nothing on it.
const MUSICBRAINZ = 'https://musicbrainz.org';

// The match carries the Cover Art Archive image id, so the thumbnail URL can be
// built directly instead of asking the archive. 250px is ample for the card.
function coverArtUrl(mapping) {
  if (!mapping?.caa_release_mbid || !mapping?.caa_id) return null;
  return `https://coverartarchive.org/release/${mapping.caa_release_mbid}/${mapping.caa_id}-250.jpg`;
}

// The album page is the release group (the record), not one pressing of it.
function albumPageUrl(mapping) {
  if (mapping?.release_group_mbid) return `${MUSICBRAINZ}/release-group/${mapping.release_group_mbid}`;
  if (mapping?.release_mbid) return `${MUSICBRAINZ}/release/${mapping.release_mbid}`;
  return null;
}

// `albumUrl` is working data for groupAlbums only; fetchMusicList strips it so
// it never reaches the JSON.
function normalizeListen(listen, { nowPlaying = false } = {}) {
  const meta = listen.track_metadata ?? {};
  const mapping = meta.mbid_mapping;
  return {
    kind: 'track',
    track: meta.track_name ?? null,
    artist: meta.artist_name ?? null,
    album: meta.release_name || null,
    url: mapping?.recording_mbid ? `${MUSICBRAINZ}/recording/${mapping.recording_mbid}` : null,
    image: coverArtUrl(mapping),
    playedAt: !nowPlaying && listen.listened_at
      ? new Date(listen.listened_at * 1000).toISOString()
      : null,
    nowPlaying,
    albumUrl: albumPageUrl(mapping),
  };
}

// Collapse runs of the same track played back-to-back into a single entry, so
// a song looped five times doesn't fill the timeline.
function dedupeConsecutive(tracks) {
  const out = [];
  for (const t of tracks) {
    const prev = out[out.length - 1];
    if (prev && prev.track === t.track && prev.artist === t.artist) continue;
    out.push(t);
  }
  return out;
}

// Album identity is the artist+album name pair, case- and whitespace-insensitive
// (scrobblers are inconsistent about both). Null when either name is missing, which
// is common for singles and some scrobblers. The two halves are joined on a NUL,
// written as an escape so this file stays plain text: no real name contains one,
// so no artist/album pair can collide with a different one.
function albumKey(t) {
  if (!t.artist || !t.album) return null;
  return `${t.artist.trim().toLowerCase()}\u0000${t.album.trim().toLowerCase()}`;
}

// Listening is mostly album-shaped, so five raw scrobbles tend to be five songs
// off one record — near-identical rows covering a single afternoon. Collapse
// each album into one row instead, which buys back timeline coverage.
//
// Grouping spans the whole fetched history rather than consecutive runs, so an
// album played in June and again in July is one row dated July. Below
// ALBUM_MIN_TRACKS distinct tracks it reads as shuffle or playlist listening,
// and those stay individual track rows — a wall of "1 track" albums would be
// worse than the tracks themselves.
function groupAlbums(tracks) {
  const groups = new Map();
  for (const t of tracks) {
    // A now-playing track hasn't been scrobbled yet and carries no timestamp.
    // It's the live moment, so it always stays a row of its own.
    const key = t.nowPlaying ? null : albumKey(t);
    if (!key) continue;
    const group = groups.get(key);
    // Tracks arrive newest-first, so the first one seen holds the latest play,
    // the album art to show, and the timestamp the row sorts by.
    if (group) group.tracks.add((t.track ?? '').trim().toLowerCase());
    else groups.set(key, { latest: t, tracks: new Set([(t.track ?? '').trim().toLowerCase()]) });
  }

  const out = [];
  const emitted = new Set();
  for (const t of tracks) {
    const key = t.nowPlaying ? null : albumKey(t);
    const group = key ? groups.get(key) : null;
    if (!group || group.tracks.size < ALBUM_MIN_TRACKS) {
      out.push(t);
      continue;
    }
    if (emitted.has(key)) continue; // already stood in for this album, higher up
    emitted.add(key);
    const { latest } = group;
    out.push({
      kind: 'album',
      album: latest.album,
      artist: latest.artist,
      trackCount: group.tracks.size,
      url: latest.albumUrl ?? latest.url,
      image: latest.image,
      playedAt: latest.playedAt,
      nowPlaying: false,
    });
  }
  return out;
}

// One attempt. Throws with `retry` set when a second try could plausibly
// succeed: a network error, a 5xx or 429, or a page that isn't JSON. On 13
// December 2026 a run got an HTML page with a 200 status, presumably a
// maintenance or error page, and since GitHub's cron fires far less often than
// every four hours, that one reply left the card stale for most of a day.
async function listenbrainzAttempt(url, path) {
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': LISTENBRAINZ_UA } });
  } catch (err) {
    throw Object.assign(new Error(`ListenBrainz network error on ${path}: ${err.message}`), { retry: true });
  }
  const type = res.headers.get('content-type') ?? '';
  const retry = res.status >= 500 || res.status === 429 || !type.includes('json');
  if (!res.ok || !type.includes('json')) {
    const body = await res.text().catch(() => '');
    const title = body.match(/<title>([^<]*)/i)?.[1]?.trim();
    const what = title ? `page "${title}"` : type || 'no content type';
    throw Object.assign(new Error(`ListenBrainz ${res.status} on ${path} (${what})`), { retry });
  }
  return res.json();
}

const LISTENBRAINZ_RETRY_MS = 5000;

// A retryable failure gets exactly one more try, so a bad moment costs one
// extra request rather than the whole run. A 4xx such as an unknown user isn't
// retried: it would only fail the same way.
async function listenbrainzGet(path, params = {}) {
  const url = new URL(path, LISTENBRAINZ_API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  try {
    return await listenbrainzAttempt(url, path);
  } catch (err) {
    if (!err.retry) throw err;
    console.warn(`[feeds] ${err.message}; retrying once`);
    await new Promise((resolve) => setTimeout(resolve, LISTENBRAINZ_RETRY_MS));
    return listenbrainzAttempt(url, path);
  }
}

// What a row stands for: an album row is its album, a track row its track.
function musicRowKey(row) {
  if (row.kind === 'album') {
    const album = albumKey(row);
    return album ? `album:${album}` : null;
  }
  return `track:${(row.artist ?? '').trim().toLowerCase()}\u0000${(row.track ?? '').trim().toLowerCase()}`;
}

// What would make an older row redundant: the same row, or — for a track — a
// fresh album row for the record it's on. Another song off the same album
// played as a single track doesn't count.
function musicRowCoveredBy(row) {
  const keys = [musicRowKey(row)];
  const album = albumKey(row);
  if (row.kind === 'track' && album) keys.push(`album:${album}`);
  return keys.filter(Boolean);
}

// A fetch only sees its last 200 listens, and a successful one used to replace
// the list outright. Rows from before the oldest listen fetched can't have been
// re-seen, so carry them over from the previous snapshot instead of losing
// them — which is also what keeps the pre-ListenBrainz (Last.fm) rows through
// the handover until they age out of the window. A carried row already
// represented by a fresh row (same track, or same album) is dropped.
function carryOlderRows(fresh, previous, oldestFetched) {
  if (!Array.isArray(previous) || !oldestFetched) return fresh;
  const cutoff = new Date(oldestFetched).getTime();
  const seen = new Set(fresh.map(musicRowKey).filter(Boolean));
  const carried = previous.filter((row) => {
    if (row.nowPlaying || !row.playedAt) return false;
    if (new Date(row.playedAt).getTime() >= cutoff) return false;
    return !musicRowCoveredBy(row).some((k) => seen.has(k));
  });
  return [...fresh, ...carried];
}

async function fetchMusicList(previous) {
  const user = process.env.LISTENBRAINZ_USERNAME;
  if (!user) {
    console.warn('[feeds] ListenBrainz env missing; skipping listening');
    return null;
  }
  const userPath = `user/${encodeURIComponent(user)}/`;
  // Album grouping needs headroom: 30 listens is only about three records.
  const json = await listenbrainzGet(`${userPath}listens`, { count: '200' });
  const listens = json?.payload?.listens;
  if (!Array.isArray(listens) || listens.length === 0) return null;

  // Now playing is a separate call. It's a nicety, so its failure costs only
  // the live row, never the listens already fetched.
  let playing = [];
  try {
    const now = await listenbrainzGet(`${userPath}playing-now`);
    playing = (now?.payload?.listens ?? []).map((l) => normalizeListen(l, { nowPlaying: true }));
  } catch (err) {
    console.error('[feeds] ListenBrainz playing-now failed:', err.message);
  }

  const tracks = [...playing, ...listens.map((l) => normalizeListen(l))];
  const grouped = groupAlbums(dedupeConsecutive(tracks)).map(({ albumUrl, ...row }) => row);
  const oldest = tracks.reduce(
    (min, t) => (t.playedAt && (!min || t.playedAt < min) ? t.playedAt : min),
    null,
  );
  // Return the full list; the ~3-month window and per-type cap are enforced
  // centrally in clampMedia so every write obeys them.
  return carryOlderRows(grouped, previous, oldest);
}

// ---------------------------------------------------------------------------
// RSS helpers (Goodreads + Letterboxd)
// ---------------------------------------------------------------------------

// Pulls a single field out of an <item>...</item> block, with or without a
// CDATA wrapper. Goodreads wraps most fields in CDATA but a few (like pubDate)
// aren't.
function rssField(itemXml, tag) {
  const re = new RegExp(
    `<${tag}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`,
  );
  const m = itemXml.match(re);
  if (!m) return null;
  const value = m[1].trim();
  return value.length ? value : null;
}

function eachItem(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
}

function toIso(rfc822) {
  if (!rfc822) return null;
  const d = new Date(rfc822);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ---------------------------------------------------------------------------
// Goodreads — currently reading (Now) + read shelf (Media)
// ---------------------------------------------------------------------------
//
// Goodreads retired its public shelf RSS feeds around 28 October 2026. What's
// left without signing in is the shelf widget: a JavaScript snippet holding
// rendered HTML. Two quirks shape everything below:
//   - settings stick to the widget_id. Any number works as an id, but the
//     *first* request for a (user, widget_id) fixes its shelf, size and sort;
//     later query params are ignored. So each shelf gets its own id, picked
//     once, and every request still sends the full settings in case Goodreads
//     ever forgets them. The response names its shelf, which is checked, so a
//     mis-set id fails soft instead of putting the wrong shelf on the site.
//     Changing any setting means picking a new id.
//   - it carries no dates at all. A book is dated by when this job first sees
//     it: started when it reaches currently-reading, finished when it reaches
//     read. That's up to one cron interval late, and honest about it.

const GOODREADS_UA = 'pedrocastro.eu/1.0 (+https://pedrocastro.eu)';
const GOODREADS_WIDGETS = {
  'currently-reading': { id: 167472970, num: 3, sort: 'date_started' },
  read: { id: 446372959, num: 10, sort: 'date_read' },
};
// More new books than this in a single run isn't reading, it's a re-pointed or
// misconfigured widget — re-baseline instead of stamping them all "today".
const MAX_NEW_BOOKS_PER_RUN = 3;
const BOOKS_SEEN_LIMIT = 50;

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

// The widget is `var widget_code = '<html, JS-escaped>';` plus loader code.
// Pull the string out and undo the JS escaping to get plain HTML.
function widgetHtml(js) {
  const m = js.match(/var widget_code = '((?:[^'\\]|\\.)*)'/);
  if (!m) throw new Error('Goodreads widget: no widget_code in response');
  return m[1].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

function parseWidgetBook(block) {
  const titleDiv = block.match(/class="gr_custom_title_\w*">\s*<a [^>]*href="([^"]*)"[^>]*>([^<]*)</);
  const coverA = block.match(/class="gr_custom_book_container_\w*">\s*<a title="([^"]*)"/);
  const title = decodeEntities(coverA?.[1] || titleDiv?.[2] || '');
  if (!title) return null;
  const author = block.match(/class="gr_custom_author_\w*">[\s\S]*?<a [^>]*>([^<]*)</)?.[1];
  const img = block.match(/<img [^>]*src="(https:\/\/i\.gr-assets\.com\/[^"]+)"/)?.[1] ?? null;
  // The links point at the review; the cover path carries the book id, so link
  // to the book itself, falling back to the review page if it's ever missing.
  const bookId = img?.match(/\/books\/\d+[a-z]\/(\d+)\./)?.[1];
  const url = bookId
    ? `https://www.goodreads.com/book/show/${bookId}`
    : titleDiv?.[1].split('?')[0] ?? null;
  // Widget covers are 75px thumbnails; dropping the size suffix serves the
  // original. Placeholder covers ("nophoto") aren't worth showing.
  const cover = img && !img.includes('nophoto') ? img.replace(/\._S[XY]\d+_(?=\.)/, '') : null;
  return { title, author: author ? decodeEntities(author) : null, url, cover };
}

async function fetchGoodreadsWidget(shelf) {
  const userId = process.env.GOODREADS_USER_ID;
  if (!userId) {
    console.warn('[feeds] Goodreads env missing; skipping', shelf);
    return null;
  }
  const { id, num, sort } = GOODREADS_WIDGETS[shelf];
  const params = new URLSearchParams({
    shelf, num_books: String(num), sort, order: 'd', widget_id: String(id),
  });
  const url = `https://www.goodreads.com/review/custom_widget/${userId}?${params}`;
  const res = await fetch(url, { headers: { 'user-agent': GOODREADS_UA } });
  if (!res.ok) throw new Error(`Goodreads ${res.status}`);
  const html = widgetHtml(await res.text());
  const got = html.match(/[?&]shelf=([\w-]+)/)?.[1];
  if (got !== shelf) throw new Error(`Goodreads widget ${id} serves shelf "${got}", not "${shelf}"`);
  return html
    .split(/class="gr_custom_each_container_\w*"/)
    .slice(1)
    .map(parseWidgetBook)
    .filter(Boolean);
}

// Now: the one book currently being read. Same book as last run keeps its
// date; a new one is dated now.
async function fetchReading(prev) {
  const books = await fetchGoodreadsWidget('currently-reading');
  const book = books?.[0];
  if (!book) return null; // failed or empty: keep the previous card
  const startedAt =
    prev?.url && prev.url === book.url && prev.startedAt ? prev.startedAt : new Date().toISOString();
  return { ...book, startedAt };
}

// Media: finished books. The widget has no dates, so the stored list is the
// record: books already there keep their dates, and a book is added only when
// it newly appears on the read shelf. `seen` remembers what was on the shelf,
// so a first run (or a re-baseline) doesn't stamp years of history as "today".
async function fetchBooksList(prevBooks, prevSeen, prevReading) {
  const shelf = await fetchGoodreadsWidget('read');
  if (!shelf?.length) return null; // failed or empty: keep everything as it was

  const stored = Array.isArray(prevBooks) ? prevBooks : [];
  const known = new Set([...(prevSeen ?? []), ...stored.map((b) => b.url)]);
  const nowIso = new Date().toISOString();
  let fresh;
  if (!prevSeen) {
    // First run: only the book that just left the Now card counts as new.
    fresh = shelf.filter((b) => prevReading?.url && b.url === prevReading.url && !known.has(b.url));
    console.log(`[feeds] books: baselined ${shelf.length} read books`);
  } else {
    fresh = shelf.filter((b) => !known.has(b.url));
    if (fresh.length > MAX_NEW_BOOKS_PER_RUN) {
      console.warn(`[feeds] books: ${fresh.length} new at once; re-baselining instead of dating them today`);
      fresh = [];
    }
  }

  const list = [...fresh.map((b) => ({ ...b, readAt: nowIso })), ...stored].sort((a, b) =>
    (b.readAt ?? '').localeCompare(a.readAt ?? ''),
  );
  const seen = [...new Set([...shelf.map((b) => b.url), ...(prevSeen ?? [])])].slice(0, BOOKS_SEEN_LIMIT);
  return { list, seen };
}

// ---------------------------------------------------------------------------
// Letterboxd — watched films
// ---------------------------------------------------------------------------

// The RSS <link> is the user's diary entry (e.g. .../zanakii/film/<slug>/ or
// .../zanakii/film/<slug>/2/ for a rewatch). Rewrite to the canonical film page
// (.../film/<slug>/) so the link lands on the movie, not the personal log entry.
function letterboxdFilmUrl(entryLink) {
  if (!entryLink) return null;
  const m = entryLink.match(/letterboxd\.com\/[^/]+\/film\/([^/]+)/);
  return m ? `https://letterboxd.com/film/${m[1]}/` : entryLink;
}

// The feed mixes diary entries, reviews and list activity, ordered by when each
// entry was *logged* — not when the film was watched. We sort by watchedDate so
// a film logged today but watched years ago doesn't trump a recent watch.
async function fetchFilmsList() {
  const user = process.env.LETTERBOXD_USERNAME;
  if (!user) {
    console.warn('[feeds] Letterboxd env missing; skipping watching');
    return null;
  }
  const res = await fetch(`https://letterboxd.com/${user}/rss/`, {
    headers: { 'user-agent': 'pedrocastro.eu/1.0 (+https://pedrocastro.eu)' },
  });
  if (!res.ok) throw new Error(`Letterboxd ${res.status}`);
  const xml = await res.text();

  const films = [];
  for (const item of eachItem(xml)) {
    const watchedAt = toIso(rssField(item, 'letterboxd:watchedDate'));
    // Only diary entries carry a watchedDate; reviews/list edits don't.
    if (!watchedAt) continue;
    const ratingRaw = rssField(item, 'letterboxd:memberRating');
    const rating = ratingRaw != null ? Number(ratingRaw) : null;
    // The poster is only available as an <img> inside the description HTML.
    const poster = rssField(item, 'description')?.match(/<img[^>]+src="([^"]+)"/)?.[1];
    const title = rssField(item, 'letterboxd:filmTitle');
    if (!title) continue;
    films.push({
      title,
      year: rssField(item, 'letterboxd:filmYear'),
      rating: Number.isFinite(rating) ? rating : null,
      rewatch: rssField(item, 'letterboxd:rewatch') === 'Yes',
      url: letterboxdFilmUrl(rssField(item, 'link')),
      poster: poster || null,
      watchedAt,
    });
  }
  films.sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));
  // As with books: null means "keep previous data"; window + cap are central.
  return films.length ? films : null;
}

// ---------------------------------------------------------------------------
// Simkl — watched series (manual refresh only)
// ---------------------------------------------------------------------------

const SIMKL_API = 'https://api.simkl.com';
const SIMKL_UA = 'pedrocastro.eu/1.0 (+https://pedrocastro.eu)';

// Simkl AUTH V2 access tokens last 7 days, so every run trades the stored
// refresh token for a fresh one. The refresh token itself doesn't rotate — the
// same string comes back each time — so there's nothing to write back; it only
// has to be used within 180 days of its last use or it lapses (re-link with
// scripts/simkl-token.mjs). A device client has no secret to send.
let accessToken = null;
async function simklAccessToken() {
  if (accessToken) return accessToken;
  const res = await fetch(`${SIMKL_API}/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': SIMKL_UA,
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: process.env.SIMKL_REFRESH_TOKEN,
      client_id: process.env.SIMKL_CLIENT_ID,
    }),
  });
  if (!res.ok) throw new Error(`Simkl token ${res.status}`);
  const json = await res.json();
  if (!json.access_token) throw new Error('Simkl token response carried no access_token');
  accessToken = json.access_token;
  return accessToken;
}

// Simkl's API rules want the client id and app name/version on every request,
// plus a User-Agent that identifies the app.
// `auth: false` is for the public catalogue (episode lists), which needs no user
// token — so a lapsed login can't cost us episode titles we already have.
async function simklGet(path, params = {}, { auth = true } = {}) {
  const url = new URL(path, SIMKL_API);
  url.searchParams.set('client_id', process.env.SIMKL_CLIENT_ID);
  url.searchParams.set('app-name', 'pedrocastro-eu');
  url.searchParams.set('app-version', '1.0');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await fetch(url, {
    headers: {
      ...(auth ? { authorization: `Bearer ${await simklAccessToken()}` } : {}),
      'user-agent': SIMKL_UA,
    },
  });
  if (!res.ok) throw new Error(`Simkl ${res.status}`);
  return res.json();
}

// The most recently watched episode of a library entry. Per-episode timestamps
// (episode_watched_at=yes) are the accurate source; `last_watched` ("S02E05", or
// "E12" with no season) plus `last_watched_at` is the fallback when they're absent.
function latestEpisode(entry) {
  let best = null;
  for (const season of entry.seasons ?? []) {
    for (const ep of season.episodes ?? []) {
      const watchedAt = toIso(ep.watched_at);
      if (watchedAt && (!best || watchedAt > best.watchedAt)) {
        best = { season: season.number ?? null, number: ep.number ?? null, watchedAt };
      }
    }
  }
  if (best) return best;
  const m = entry.last_watched?.match(/^(?:S(\d+))?E(\d+)$/i);
  return {
    season: m?.[1] ? Number(m[1]) : null,
    number: m?.[2] ? Number(m[2]) : null,
    watchedAt: toIso(entry.last_watched_at),
  };
}

function normalizeShow(entry, type) {
  const show = entry.show;
  if (!show?.title) return null;
  const { simkl, slug } = show.ids ?? {};
  return {
    show: show.title,
    year: show.year ?? null,
    ...latestEpisode(entry),
    // Filled in afterwards from the catalogue; the id is what that lookup and
    // its cache are keyed on.
    episode: null,
    simkl: simkl ?? null,
    // Linking each row to its Simkl page is also the attribution Simkl asks for.
    url: simkl ? `https://simkl.com/${type}/${simkl}${slug ? `/${slug}` : ''}` : null,
    // Simkl serves posters through this resizing proxy; `_c` is 170×250.
    image: show.poster
      ? `https://wsrv.nl/?url=https://simkl.in/posters/${show.poster}_c.webp&q=90`
      : null,
  };
}

// Returns { list, activity } when Simkl was asked, or null to carry the previous
// snapshot forward: on scheduled runs, when credentials are missing, and when
// nothing has moved since the last manual refresh.
async function fetchSeriesList(prevActivity) {
  if (process.env.SIMKL_REFRESH !== '1') return null;
  if (!process.env.SIMKL_CLIENT_ID || !process.env.SIMKL_REFRESH_TOKEN) {
    console.warn('[feeds] Simkl env missing; skipping series');
    return null;
  }
  // Simkl's sync rule: read the activity timestamps first, and only pull the
  // library when something has changed.
  const activities = await simklGet('/sync/activities');
  const activity =
    [activities?.tv_shows?.all, activities?.anime?.all].map(toIso).filter(Boolean).sort().pop() ??
    null;
  if (activity && activity === prevActivity) {
    console.log('[feeds] Simkl unchanged since last refresh; keeping series');
    return null;
  }
  // Only entries touched inside the timeline window can reach it. One request
  // after the other: Simkl's sync guide discourages parallel calls.
  const params = {
    extended: 'full',
    episode_watched_at: 'yes',
    date_from: new Date(windowStart()).toISOString(),
  };
  const shows = await simklGet('/sync/all-items/shows', params);
  const anime = await simklGet('/sync/all-items/anime', params);
  const list = [
    ...(shows?.shows ?? []).map((e) => normalizeShow(e, 'tv')),
    ...(anime?.anime ?? []).map((e) => normalizeShow(e, 'anime')),
  ]
    .filter((s) => s?.watchedAt)
    .sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));
  // As with books and films, an empty list keeps the previous data.
  return { list: list.length ? list : null, activity };
}

// Episode titles aren't in the library payload, so they come from the show's
// catalogue entry — public data, no user token. Called with the already-clamped
// list so only rows that reach the timeline cost a request.
//
// Titles are reused from the previous snapshot while a row's episode is
// unchanged, so a refresh that adds one episode makes one request, not five. A
// failed lookup leaves the row as "S1E8" rather than blanking anything.
async function withEpisodeTitles(series, prevSeries) {
  // A previous row carries its answer, including `null` for "the catalogue has
  // no title for this episode" — so a known-untitled row isn't asked about
  // again. A row whose lookup *failed* has no `episode` key at all (undefined
  // is dropped on write), which is what makes that case retry later.
  const cache = new Map();
  for (const p of prevSeries ?? []) {
    if (p.simkl && p.episode !== undefined) cache.set(`${p.simkl}|${p.season}|${p.number}`, p.episode);
  }
  // Same rule as the library itself: Simkl is only called on a manual refresh.
  // On every other run an unresolved row keeps its numbers and waits.
  const mayFetch = process.env.SIMKL_REFRESH === '1';
  for (const s of series) {
    if (s.episode || !s.simkl || s.number == null) continue;
    const key = `${s.simkl}|${s.season}|${s.number}`;
    if (cache.has(key)) {
      s.episode = cache.get(key);
      continue;
    }
    if (!mayFetch) {
      s.episode = undefined;
      continue;
    }
    try {
      const episodes = await simklGet(`/tv/episodes/${s.simkl}`, {}, { auth: false });
      // Specials carry no season/episode numbers, so they match nothing here.
      const match = (Array.isArray(episodes) ? episodes : []).find(
        (e) => e.episode === s.number && (s.season == null || e.season === s.season),
      );
      s.episode = match?.title ?? null;
    } catch (err) {
      console.error('[feeds] Simkl episode title failed:', err.message);
      s.episode = undefined;
    }
  }
  return series;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

// The single point of truth for the timeline rules: at most MEDIA_LIMIT items
// per type, none older than MEDIA_MAX_AGE_MS. Applied to the final lists right
// before writing, so it holds whether the data was freshly fetched or carried
// over from the previous snapshot on a failed fetch. Now-playing music has no
// timestamp yet, so it's kept regardless of the window.
function clampMedia(list, dateKey, { keepNowPlaying = false } = {}) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => (keepNowPlaying && item.nowPlaying) || withinWindow(item[dateKey]))
    .slice(0, MEDIA_LIMIT);
}

async function safe(label, fn, fallback) {
  try {
    const value = await fn();
    return value ?? fallback;
  } catch (err) {
    console.error(`[feeds] ${label} failed:`, err.message);
    return fallback;
  }
}

const prevNow = await readJson(NOW_PATH);
const prevMedia = await readJson(MEDIA_PATH);

const musicList = await safe('music', () => fetchMusicList(prevMedia?.music), prevMedia?.music ?? null);
const reading = await safe('reading', () => fetchReading(prevNow?.reading), prevNow?.reading ?? null);
const booksFetch = await safe(
  'books',
  () => fetchBooksList(prevMedia?.books, prevMedia?.booksSeen, prevNow?.reading),
  null,
);
const booksList = booksFetch?.list ?? prevMedia?.books ?? null;
const filmsList = await safe('films', fetchFilmsList, prevMedia?.films ?? null);
const seriesFetch = await safe('series', () => fetchSeriesList(prevMedia?.seriesActivity), null);
const seriesList = seriesFetch?.list ?? prevMedia?.series ?? null;

// Clamp first, then resolve titles, so a lookup only happens for rows that
// actually reach the timeline.
const series = await safe(
  'episode titles',
  () => withEpisodeTitles(clampMedia(seriesList, 'watchedAt'), prevMedia?.series),
  clampMedia(seriesList, 'watchedAt'),
);

const updatedAt = new Date().toISOString();

const now = {
  updatedAt,
  // The freshest music row, album- or track-shaped: a now-playing track wins
  // because it's genuinely happening now, otherwise it's the last album played.
  listening: musicList?.[0] ??
    prevNow?.listening ?? {
      kind: 'track', track: null, artist: null, album: null, url: null, image: null, playedAt: null, nowPlaying: false,
    },
  reading: reading ?? {
    title: null, author: null, url: null, cover: null, startedAt: null,
  },
  watching: filmsList?.[0] ??
    prevNow?.watching ?? {
      title: null, year: null, rating: null, rewatch: false, url: null, poster: null, watchedAt: null,
    },
  series: series[0] ??
    prevNow?.series ?? {
      show: null, year: null, season: null, number: null, episode: null, simkl: null,
      watchedAt: null, url: null, image: null,
    },
};

const media = {
  updatedAt,
  music: clampMedia(musicList, 'playedAt', { keepNowPlaying: true }),
  books: clampMedia(booksList, 'readAt'),
  // What was on the Goodreads read shelf last run. The widget has no dates, so
  // this is how a newly finished book is told apart from old history.
  booksSeen: booksFetch?.seen ?? prevMedia?.booksSeen ?? null,
  films: clampMedia(filmsList, 'watchedAt'),
  series,
  // The Simkl activity stamp the series list was pulled at, so the next manual
  // refresh can skip the library pull when nothing has changed.
  seriesActivity: seriesFetch?.activity ?? prevMedia?.seriesActivity ?? null,
};

await writeFile(NOW_PATH, JSON.stringify(now, null, 2) + '\n');
await writeFile(MEDIA_PATH, JSON.stringify(media, null, 2) + '\n');
console.log('[feeds] wrote', NOW_PATH, 'and', MEDIA_PATH);
