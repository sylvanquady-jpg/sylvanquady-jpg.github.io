// Builds the "crate": the artist on the turntable, the peers the visitor added,
// and the records around them, with how strongly each one is connected.
//
// Sources (all free, no keys):
//   Deezer related artists      for the center artist and for every peer
//   ListenBrainz similar artists for the center artist, only when confirmed
// A record linked to several anchors (center + peers) is "shared" and ranks
// higher; this mirrors picking benchmark peers and looking at their overlap.

import {
  getArtist, getAlbums, getRelated, getTop, searchArtists,
  genreMix, genreFamily, dominantGenre,
} from './deezer.js';
import { confirmedSimilar, norm } from './listenbrainz.js';

const MAX_RECORDS = 36;

function dzNode(a) {
  return {
    key: `dz:${a.id}`,
    dzId: a.id,
    name: a.name,
    picture: a.picture_medium || a.picture || null,
    pictureBig: a.picture_big || a.picture_medium || null,
    fans: a.nb_fan ?? null,
    sources: new Set(),
    anchors: new Set(),
  };
}

export async function buildCrate({ centerId, genre = null, peerIds = [], onProgress = () => {} }) {
  onProgress('Pulling the record…');
  const [artist, albums] = await Promise.all([getArtist(centerId), getAlbums(centerId)]);
  const mix = genreMix(albums);
  // Rule: when one profile mixes several same-name artists, default to the
  // most-streamed one (by Deezer track popularity), unless the user picked.
  let chosen = null;
  let chosenBy = 'only';
  if (genre != null) {
    chosen = genreFamily(Number(genre));
    chosenBy = 'user';
  } else if (mix.mixed) {
    const plays = await playsByGenre(centerId, albums);
    const best = [...plays.entries()].sort((a, b) => b[1] - a[1])[0];
    chosen = best ? best[0] : mix.mix[0].id;
    chosenBy = best ? 'streams' : 'releases';
    mix.plays = plays;
  } else {
    chosen = mix.mix[0] ? mix.mix[0].id : null;
  }

  const nodes = new Map();
  const links = new Map();
  const center = { ...dzNode(artist), role: 'center' };
  center.anchors.add(center.key);
  nodes.set(center.key, center);

  const addLink = (a, b, source, weight = 1) => {
    const id = a < b ? `${a}|${b}` : `${b}|${a}`;
    const l = links.get(id) || { source: a, target: b, weight: 0, sources: new Set() };
    l.weight += weight;
    l.sources.add(source);
    links.set(id, l);
  };

  // Center artist's related records, filtered to the chosen genre so a shared
  // name (several artists on one profile) doesn't fill the crate with strangers.
  onProgress('Flipping through related records…');
  const related = await getRelated(centerId, 20).catch(() => []);
  const genres = await Promise.all(related.map((r) => dominantGenre(r.id)));
  let dropped = 0;
  related.forEach((r, i) => {
    const g = genres[i];
    if (chosen != null && g != null && genreFamily(g) !== chosen) { dropped++; return; }
    const n = nodes.get(`dz:${r.id}`) || { ...dzNode(r), role: 'record', rank: i };
    n.sources.add('deezer');
    n.anchors.add(center.key);
    nodes.set(n.key, n);
    addLink(center.key, n.key, 'deezer');
  });

  // Peers the visitor added, and their related records.
  const peers = [];
  if (peerIds.length) onProgress('Digging through your peers\u2019 crates…');
  await Promise.all(peerIds.map(async (pid) => {
    try {
      const [pa, prel] = await Promise.all([getArtist(pid), getRelated(pid, 20)]);
      const pn = nodes.get(`dz:${pa.id}`) || dzNode(pa);
      pn.role = 'peer';
      pn.sources.add('peer');
      pn.anchors.add(pn.key);
      nodes.set(pn.key, pn);
      peers.push(pn);
      addLink(center.key, pn.key, 'peer', 2);
      prel.forEach((r, i) => {
        if (r.id === center.dzId) return;
        const n = nodes.get(`dz:${r.id}`) || { ...dzNode(r), role: 'record', rank: i };
        n.sources.add('deezer');
        n.anchors.add(pn.key);
        nodes.set(n.key, n);
        addLink(pn.key, n.key, 'deezer');
      });
    } catch { /* skip a peer that fails to load */ }
  }));

  // ListenBrainz, confirmed against what Deezer already shows.
  onProgress('Checking listening data…');
  const known = [...nodes.values()].filter((n) => n.role !== 'center').map((n) => n.name);
  let lb = null;
  if (known.length >= 2) lb = await confirmedSimilar(artist.name, known);
  if (lb) {
    const byName = new Map([...nodes.values()].map((n) => [norm(n.name), n]));
    lb.similar.forEach((s, i) => {
      let n = byName.get(norm(s.name));
      if (!n) {
        if (i >= 12) return;
        n = {
          key: `lb:${norm(s.name)}`, dzId: null, name: s.name, picture: null, fans: null,
          sources: new Set(), anchors: new Set(), role: 'record', rank: i, mbid: s.mbid,
        };
        nodes.set(n.key, n);
        byName.set(norm(s.name), n);
      }
      if (n.role === 'center') return;
      n.sources.add('listenbrainz');
      n.anchors.add(center.key);
      addLink(center.key, n.key, 'listenbrainz');
    });
  }

  // Score and trim the records.
  for (const n of nodes.values()) {
    if (n.role !== 'record') continue;
    const shared = n.anchors.size;
    const both = n.sources.has('deezer') && n.sources.has('listenbrainz');
    n.shared = shared;
    n.score = shared * 3 + (n.anchors.has(center.key) ? 1.5 : 0) + (both ? 2 : 0) - (n.rank || 0) * 0.05;
  }
  const records = [...nodes.values()].filter((n) => n.role === 'record').sort((a, b) => b.score - a.score);
  const keep = new Set([center.key, ...peers.map((p) => p.key), ...records.slice(0, MAX_RECORDS).map((r) => r.key)]);
  const finalNodes = [...nodes.values()].filter((n) => keep.has(n.key));
  const finalLinks = [...links.values()].filter((l) => keep.has(l.source) && keep.has(l.target));

  return {
    artist,
    center,
    mix,
    genre: chosen,
    chosenBy,
    dropped,
    relatedTotal: related.length,
    peers,
    lb: lb ? { overlap: lb.overlap, mbid: lb.mbid } : null,
    nodes: finalNodes,
    links: finalLinks,
    albums,
  };
}

// Everyone who might be meant by a name: one entry per Deezer profile, or one
// per genre slice when a profile mixes several same-name artists. Sorted so
// the most-streamed comes first (profiles by fans, slices by plays).
export async function nameCandidates(ids) {
  const out = [];
  const profiles = await Promise.all(ids.map(async (id) => {
    try {
      const [artist, albums, top] = await Promise.all([getArtist(id), getAlbums(id), getTop(id, 50)]);
      return { artist, albums, top };
    } catch {
      return null;
    }
  }));
  profiles.filter(Boolean)
    .sort((a, b) => (b.artist.nb_fan || 0) - (a.artist.nb_fan || 0))
    .forEach(({ artist, albums, top }) => {
      const mix = genreMix(albums);
      const albumGenre = new Map(albums.map((a) => [a.id, a.genre_id]));
      const famOf = (t) => {
        const g = albumGenre.get(t.album && t.album.id);
        return g == null || g < 1 ? null : genreFamily(g);
      };
      if (!mix.mixed) {
        const t = top[0];
        out.push({
          id: artist.id, genre: null, name: artist.name, genreName: mix.mix[0] ? mix.mix[0].name : null,
          picture: artist.picture_medium, fans: artist.nb_fan, topTrack: t ? t.title : null, plays: null,
        });
        return;
      }
      const slices = mix.mix.filter((g) => g.share >= 0.12 && g.n >= 3).map((g) => {
        const tracks = top.filter((t) => famOf(t) === g.id);
        return {
          id: artist.id, genre: g.id, name: artist.name, genreName: g.name,
          picture: tracks[0] && tracks[0].album ? tracks[0].album.cover_medium : artist.picture_medium,
          fans: null, topTrack: tracks[0] ? tracks[0].title : null,
          plays: tracks.reduce((s, t) => s + (t.rank || 0), 0),
          releases: g.n,
        };
      }).sort((a, b) => b.plays - a.plays);
      out.push(...slices);
    });
  return out;
}

// Sum Deezer popularity rank of the profile's most-played tracks per genre
// family, as a stand-in for "streams" for each artist sharing the profile.
async function playsByGenre(artistId, albums) {
  const top = await getTop(artistId, 50).catch(() => []);
  const albumGenre = new Map(albums.map((a) => [a.id, a.genre_id]));
  const plays = new Map();
  for (const t of top) {
    const g = albumGenre.get(t.album && t.album.id);
    if (g == null || g < 1) continue;
    const fam = genreFamily(g);
    plays.set(fam, (plays.get(fam) || 0) + (t.rank || 0));
  }
  return plays;
}

// Top tracks for the tracklist, keeping only releases in the chosen genre when
// the profile is shared by several artists.
export async function tracklist(artistId, albums, genre, mixed) {
  const top = await getTop(artistId, 25).catch(() => []);
  const albumGenre = new Map(albums.map((a) => [a.id, a.genre_id]));
  const out = top.filter((t) => {
    if (!mixed || genre == null) return true;
    const g = albumGenre.get(t.album && t.album.id);
    return g != null && genreFamily(g) === genre;
  });
  return out.slice(0, 10);
}

// Resolve a record that only ListenBrainz knows about to a Deezer artist, so
// it can be previewed and dug into.
export async function resolveToDeezer(node) {
  if (node.dzId) return node;
  const hits = await searchArtists(node.name, 5).catch(() => []);
  const match = hits.find((h) => norm(h.name) === norm(node.name));
  if (!match) return node;
  node.dzId = match.id;
  node.picture = match.picture_medium;
  node.pictureBig = match.picture_big;
  node.fans = match.nb_fan;
  return node;
}

export async function previewFor(node) {
  await resolveToDeezer(node);
  if (!node.dzId) return null;
  if (node._preview) return node._preview;
  node._preview = await mostStreamed(node.dzId);
  return node._preview;
}

// The artist's most-streamed song: highest all-time Deezer rank among songs
// where they are the main artist (Deezer's "top" list is ordered by current
// popularity and includes features on other artists' songs).
export async function mostStreamed(artistId) {
  const top = await getTop(artistId, 25).catch(() => []);
  const withPreview = top.filter((t) => t.preview);
  const own = withPreview.filter((t) => t.artist && t.artist.id === artistId);
  const pool = own.length ? own : withPreview;
  const best = pool.sort((a, b) => (b.rank || 0) - (a.rank || 0))[0];
  return best ? { url: best.preview, title: best.title } : null;
}
