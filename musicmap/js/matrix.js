// Matrix builder: artists the visitor adds explicitly. Each member gets the
// same treatment as "Dig into" (its crate, the shared-name rule, sound tags),
// then the members are laid out so on-screen distance reflects difference:
//   vibe     MusicBrainz sound tags            (Jaccard distance)
//   genre    Deezer release genre mix          (cosine distance)
//   fanbase  overlap of related-artist crates  (Jaccard distance)
//   overall  weighted blend of the three, plus audience size
// Positions come from classical multidimensional scaling (MDS) of the
// chosen distance, so the picture is as faithful as a flat map allows.

import { buildCrate } from './crate.js';
import { mbProfile } from './tags.js';
import { norm } from './listenbrainz.js';

const STORE = 'musicmap.matrix.v1';
const GENERIC = new Set(['hip hop', 'hip-hop', 'rap', 'pop', 'rock', 'electronic', 'r&b', 'american', 'usa', 'english', 'seen live']);
const WEIGHTS = { fanbase: 0.35, vibe: 0.3, genre: 0.2, size: 0.15 };
const RECORDS_PER_MEMBER = 6;

export const METRICS = [
  { id: 'overall', label: 'Overall style' },
  { id: 'vibe', label: 'Vibe' },
  { id: 'genre', label: 'Genre' },
  { id: 'fanbase', label: 'Fanbase' },
];

// ---------- membership (saved in the browser) ----------
export function loadMembers() {
  try { return JSON.parse(localStorage.getItem(STORE) || '[]'); } catch { return []; }
}
export function saveMembers(list) {
  try { localStorage.setItem(STORE, JSON.stringify(list)); } catch { /* blocked */ }
}

// ---------- data per member ----------
const crateCache = new Map(); // `${id}|${genre}` -> crate

export async function memberData(m) {
  const key = `${m.id}|${m.genre ?? ''}`;
  if (crateCache.has(key)) return crateCache.get(key);
  const crate = await buildCrate({ centerId: m.id, genre: m.genre ?? null, peerIds: [] });
  const prof = await mbProfile(crate.artist.name, crate.genre).catch(() => null);
  const data = { crate, profile: prof && !prof.error ? prof : null };
  crateCache.set(key, data);
  return data;
}

// ---------- distances ----------
const jaccard = (a, b) => {
  if (!a.size && !b.size) return null;
  let inter = 0;
  a.forEach((x) => { if (b.has(x)) inter++; });
  return 1 - inter / (a.size + b.size - inter);
};

function genreVector(crate) {
  // A shared-name profile counts only the slice that was chosen.
  if (crate.mix.mixed && crate.genre != null) return new Map([[crate.genre, 1]]);
  const v = new Map();
  crate.mix.mix.forEach((g) => v.set(g.id, g.share));
  return v;
}
function cosineDistance(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  a.forEach((x, k) => { na += x * x; if (b.has(k)) dot += x * b.get(k); });
  b.forEach((x) => { nb += x * x; });
  if (!na || !nb) return null;
  return 1 - dot / Math.sqrt(na * nb);
}

// Records are compared by normalized name, so a Deezer record and a
// ListenBrainz-only record for the same artist count as one.
function crateSet(crate) {
  const s = new Set([norm(crate.artist.name)]);
  crate.nodes.forEach((n) => { if (n.role === 'record') s.add(norm(n.name)); });
  return s;
}

export function distances(a, b) {
  const fanA = crateSet(a.crate);
  const fanB = crateSet(b.crate);
  let fanbase = jaccard(fanA, fanB);
  // Being in each other's crate is the strongest overlap signal there is.
  const direct = fanA.has(norm(b.crate.artist.name)) || fanB.has(norm(a.crate.artist.name));
  if (fanbase != null && direct) fanbase *= 0.55;

  const tagsA = new Set((a.profile ? a.profile.tags : []).filter((t) => !GENERIC.has(t)));
  const tagsB = new Set((b.profile ? b.profile.tags : []).filter((t) => !GENERIC.has(t)));
  const vibe = tagsA.size && tagsB.size ? jaccard(tagsA, tagsB) : null;

  // Genre: Deezer release genres (60%) blended with every MusicBrainz genre
  // tag, broad ones included (40%), when both artists have tags.
  const family = cosineDistance(genreVector(a.crate), genreVector(b.crate));
  const allA = new Set(a.profile ? a.profile.tags : []);
  const allB = new Set(b.profile ? b.profile.tags : []);
  const tagGenre = allA.size && allB.size ? jaccard(allA, allB) : null;
  const genre = family == null ? tagGenre
    : tagGenre == null ? family : family * 0.6 + tagGenre * 0.4;

  const fa = a.crate.artist.nb_fan || 0;
  const fb = b.crate.artist.nb_fan || 0;
  const size = Math.min(1, Math.abs(Math.log10(fa + 1) - Math.log10(fb + 1)) / 3);

  const parts = { fanbase, vibe, genre, size };
  let sum = 0; let wsum = 0;
  Object.entries(WEIGHTS).forEach(([k, w]) => { if (parts[k] != null) { sum += parts[k] * w; wsum += w; } });
  const overall = wsum ? sum / wsum : 0.5;
  return { ...parts, overall, direct };
}

// ---------- layout: classical MDS to 2D ----------
function mds(D) {
  const n = D.length;
  if (n === 1) return [[0, 0]];
  if (n === 2) return [[-D[0][1] / 2, 0], [D[0][1] / 2, 0]];
  // Double-centered squared distances.
  const D2 = D.map((r) => r.map((x) => x * x));
  const rowMean = D2.map((r) => r.reduce((s, x) => s + x, 0) / n);
  const all = rowMean.reduce((s, x) => s + x, 0) / n;
  const B = D2.map((r, i) => r.map((x, j) => -0.5 * (x - rowMean[i] - rowMean[j] + all)));
  const eig = [];
  let M = B.map((r) => r.slice());
  for (let k = 0; k < 2; k++) {
    let v = Array.from({ length: n }, (_, i) => Math.sin(i + 1 + k));
    let lambda = 0;
    for (let it = 0; it < 200; it++) {
      const w = M.map((r) => r.reduce((s, x, j) => s + x * v[j], 0));
      const norm = Math.hypot(...w) || 1;
      lambda = norm;
      v = w.map((x) => x / norm);
    }
    // Sign of the eigenvalue: Rayleigh quotient.
    const Mv = M.map((r) => r.reduce((s, x, j) => s + x * v[j], 0));
    lambda = v.reduce((s, x, i) => s + x * Mv[i], 0);
    eig.push({ v, lambda: Math.max(0, lambda) });
    M = M.map((r, i) => r.map((x, j) => x - lambda * v[i] * v[j]));
  }
  return Array.from({ length: n }, (_, i) => [
    eig[0].v[i] * Math.sqrt(eig[0].lambda),
    eig[1].v[i] * Math.sqrt(eig[1].lambda),
  ]);
}

// Build everything the matrix view needs.
export function buildMatrix(datas, metric = 'overall') {
  const n = datas.length;
  const dist = Array.from({ length: n }, () => Array(n).fill(0));
  const detail = Array.from({ length: n }, () => Array(n).fill(null));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = distances(datas[i], datas[j]);
      detail[i][j] = d; detail[j][i] = d;
      const v = d[metric] != null ? d[metric] : d.overall;
      dist[i][j] = v; dist[j][i] = v;
    }
  }
  const pos = mds(dist);
  // Keep the layout centered and readable: 1.0 = maximally different.
  const cx = pos.reduce((s, p) => s + p[0], 0) / n;
  const cy = pos.reduce((s, p) => s + p[1], 0) / n;

  const nodes = [];
  const links = [];
  const memberKeys = new Set(datas.map((d) => d.crate.center.key));
  const memberNames = new Map(datas.map((d) => [norm(d.crate.artist.name), d.crate.center.key]));
  // A record that is one of the members (same Deezer id, or a ListenBrainz
  // entry with the same name) is the member itself, not a separate record.
  const asMember = (r) => (memberKeys.has(r.key) ? r.key : memberNames.get(norm(r.name)) || null);
  datas.forEach((d, i) => {
    const c = d.crate.center;
    nodes.push({
      ...c, role: 'member', pos: { x: pos[i][0] - cx, y: pos[i][1] - cy },
      genreName: d.crate.mix.mix.find((g) => g.id === d.crate.genre)?.name || null,
      memberIndex: i,
    });
  });

  // Records: each member's strongest few, plus every record shared by two or
  // more members (the bridges between them).
  const recs = new Map();
  datas.forEach((d) => {
    const ranked = d.crate.nodes.filter((r) => r.role === 'record').sort((a, b) => b.score - a.score);
    ranked.forEach((r, rank) => {
      if (asMember(r)) return;
      const e = recs.get(r.key) || { node: r, members: new Set(), best: Infinity };
      e.members.add(d.crate.center.key);
      e.best = Math.min(e.best, rank);
      recs.set(r.key, e);
    });
  });
  recs.forEach((e) => {
    const bridge = e.members.size > 1;
    if (!bridge && e.best >= RECORDS_PER_MEMBER) return;
    nodes.push({ ...e.node, role: 'record', shared: e.members.size, bridge, anchors: e.members });
    e.members.forEach((mk) => links.push({ source: mk, target: e.node.key, weight: bridge ? 2 : 1, sources: new Set(['deezer']) }));
  });
  // Members that sit in each other's crates get a direct line.
  datas.forEach((d) => {
    d.crate.nodes.forEach((r) => {
      const mk = r.role === 'record' ? asMember(r) : null;
      if (mk && mk !== d.crate.center.key) {
        links.push({ source: d.crate.center.key, target: mk, weight: 2, sources: new Set(['deezer']) });
      }
    });
  });

  const pairs = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      pairs.push({
        a: datas[i].crate.center.key,
        b: datas[j].crate.center.key,
        i, j,
        closeness: Math.round(100 * (1 - dist[i][j])),
        detail: detail[i][j],
      });
    }
  }
  const bridges = [...recs.values()].filter((e) => e.members.size > 1)
    .sort((a, b) => b.members.size - a.members.size || a.best - b.best)
    .map((e) => ({ node: e.node, members: [...e.members] }));

  return { nodes, links, pairs, dist, detail, bridges, metric };
}
