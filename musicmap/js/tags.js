// Sound tags and hometown for an artist, from MusicBrainz (community tags +
// begin area). Results are cached in the browser for a week, because
// MusicBrainz allows only about one request per second.

import { mbFetch, norm } from './listenbrainz.js';
import { genreFamily } from './deezer.js';

const CACHE_KEY = 'musicmap.mbprofile.v1';
const WEEK = 7 * 24 * 3600 * 1000;
let vibes = null;

export async function loadVibes() {
  if (vibes) return vibes;
  try {
    const res = await fetch('data/vibes.json');
    vibes = (await res.json()).tags || {};
  } catch {
    vibes = {};
  }
  return vibes;
}

function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { return {}; }
}
function writeCache(c) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch { /* storage full or blocked */ }
}

// Family a tag points to, if the vibes table knows it.
function tagFamily(tag) {
  const v = vibes && vibes[tag];
  return v ? genreFamily(v.family) : null;
}

// expectFamily: the Deezer genre family we believe the artist is in. A
// MusicBrainz match whose known tags all point elsewhere is a different
// person with the same name, and is skipped.
export async function mbProfile(name, expectFamily = null) {
  await loadVibes();
  const cacheKey = `${norm(name)}|${expectFamily ?? ''}`;
  const cache = readCache();
  const hit = cache[cacheKey];
  if (hit && Date.now() - hit.at < WEEK) return hit.p;

  let p = null;
  try {
    const q = encodeURIComponent(`artist:"${name}"`);
    const data = await mbFetch(`https://musicbrainz.org/ws/2/artist?query=${q}&fmt=json&limit=5`);
    const cands = (data.artists || []).filter((a) => norm(a.name) === norm(name) && (a.score || 0) >= 85);
    for (const a of cands) {
      const tags = (a.tags || [])
        .filter((t) => (t.count || 0) >= 0)
        .sort((x, y) => (y.count || 0) - (x.count || 0))
        .map((t) => t.name.toLowerCase());
      const fams = tags.map(tagFamily).filter((f) => f != null);
      if (expectFamily != null && fams.length && !fams.includes(genreFamily(expectFamily))) continue;
      p = {
        mbid: a.id,
        tags: tags.slice(0, 12),
        hometown: a['begin-area'] ? a['begin-area'].name : null,
        country: a.area ? a.area.name : null,
      };
      break;
    }
  } catch {
    return { error: true, tags: [] }; // not cached: MusicBrainz busy, try again next visit
  }
  cache[cacheKey] = { at: Date.now(), p };
  writeCache(cache);
  return p;
}

export function vibeFor(tag) {
  return vibes && vibes[tag] ? vibes[tag].vibe : null;
}
