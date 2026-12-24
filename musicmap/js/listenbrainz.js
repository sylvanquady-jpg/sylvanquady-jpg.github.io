// MusicBrainz (artist IDs) + ListenBrainz (listening-based similar artists).
// Both allow direct browser calls. MusicBrainz asks for at most 1 request per
// second, so calls are spaced out. ListenBrainz results are only trusted when
// they agree with Deezer on at least two names, because small artists often
// share a name with someone else in MusicBrainz.

const MB = 'https://musicbrainz.org/ws/2';
const LB_SIMILAR = 'https://labs.api.listenbrainz.org/similar-artists/json';
const LB_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';

// All MusicBrainz calls go through one chain, at most one per ~1.1 seconds.
let mbChain = Promise.resolve();
export function mbFetch(url) {
  const run = mbChain.then(async () => {
    for (let attempt = 0; ; attempt++) {
      await new Promise((r) => setTimeout(r, attempt ? 2500 * attempt : 1100));
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (res.ok) return res.json();
      if (res.status !== 503 || attempt >= 2) throw new Error(`MusicBrainz ${res.status}`);
    }
  });
  mbChain = run.catch(() => {});
  return run;
}

export const norm = (s) => (s || '')
  .toLowerCase()
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '');

async function candidates(name) {
  const q = encodeURIComponent(`artist:"${name}"`);
  const data = await mbFetch(`${MB}/artist?query=${q}&fmt=json&limit=5`);
  return (data.artists || []).filter((a) => norm(a.name) === norm(name) && (a.score || 0) >= 90);
}

async function similar(mbid) {
  const url = `${LB_SIMILAR}?artist_mbids=${mbid}&algorithm=${LB_ALGO}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`ListenBrainz ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

// Returns { mbid, similar: [{name, score, mbid}], overlap } or null when no
// confident match was found.
export async function confirmedSimilar(name, knownNames) {
  const known = new Set(knownNames.map(norm));
  let cands;
  try {
    cands = await candidates(name);
  } catch {
    return null;
  }
  for (const c of cands.slice(0, 2)) {
    let sims;
    try {
      sims = await similar(c.id);
    } catch {
      continue;
    }
    const overlap = sims.filter((s) => known.has(norm(s.name))).length;
    if (overlap >= 2) {
      return {
        mbid: c.id,
        overlap,
        similar: sims.slice(0, 25).map((s) => ({ name: s.name, score: s.score, mbid: s.artist_mbid })),
      };
    }
  }
  return null;
}
