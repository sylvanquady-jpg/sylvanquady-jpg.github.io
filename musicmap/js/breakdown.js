// "Fans also gravitate toward…": a reason and a score for every record in
// the crate, in two views.
//   Analyze: ranked by overlap strength (0–100, Estimated).
//   Explore: grouped into themes: Same scene, Same mood, Rising peers.

import { vibeFor } from './tags.js';
import { norm } from './listenbrainz.js';

const GENERIC = new Set(['hip hop', 'hip-hop', 'rap', 'trap rap', 'pop', 'rock', 'electronic', 'r&b', 'american', 'usa', 'english', 'seen live']);

export function overlapScore(n, model) {
  const anchors = 1 + model.peers.length;
  const sharedPart = Math.min(1, (n.anchors ? n.anchors.size : 1) / anchors);
  const rankPart = n.rank != null ? 1 - Math.min(n.rank, 20) / 20 : 0.3;
  const agree = n.sources && n.sources.has('deezer') && n.sources.has('listenbrainz') ? 1 : 0;
  return Math.round(100 * (0.55 * sharedPart + 0.3 * rankPart + 0.15 * agree));
}

// profiles: Map(nodeKey -> MusicBrainz profile or null)
export function buildBreakdown(model, profiles) {
  const center = model.center;
  const cProf = (profiles.get(center.key) && !profiles.get(center.key).error) ? profiles.get(center.key) : null;
  const anchorProfs = [center, ...model.peers].map((a) => ({ a, p: profiles.get(a.key) })).filter((x) => x.p && !x.p.error);
  const refTags = new Map(); // tag -> anchor name
  anchorProfs.forEach(({ a, p }) => p.tags.forEach((t) => { if (!refTags.has(t)) refTags.set(t, a.name); }));
  const scenes = new Map();
  anchorProfs.forEach(({ a, p }) => { if (p.hometown && !scenes.has(norm(p.hometown))) scenes.set(norm(p.hometown), { town: p.hometown, with: a.name }); });

  const records = model.nodes.filter((n) => n.role === 'record');
  const rows = records.map((n) => {
    const raw = profiles.get(n.key);
    const p = raw && !raw.error ? raw : null;
    const score = overlapScore(n, model);
    const tags = p ? p.tags : [];
    const shared = tags.filter((t) => refTags.has(t));
    const sharedVibes = [...new Set(shared.filter((t) => !GENERIC.has(t)).map(vibeFor).filter(Boolean))];
    const ownVibes = [...new Set(tags.filter((t) => !GENERIC.has(t)).map(vibeFor).filter(Boolean))];
    const scene = p && p.hometown ? scenes.get(norm(p.hometown)) || null : null;
    const moodTag = shared.find((t) => vibeFor(t) && !GENERIC.has(t)) || null;
    return {
      node: n,
      key: n.key,
      name: n.name,
      score,
      fans: n.fans,
      profile: p,
      loaded: profiles.has(n.key),
      busy: !!(raw && raw.error),
      sharedTags: shared.filter((t) => !GENERIC.has(t)).slice(0, 4),
      ownTags: tags.filter((t) => !GENERIC.has(t)).slice(0, 3),
      sharedVibes: sharedVibes.slice(0, 2),
      ownVibes: ownVibes.slice(0, 2),
      sharedWith: shared.length ? refTags.get(shared[0]) : null,
      scene,
      hometown: p ? p.hometown : null,
      moodTag,
    };
  }).sort((a, b) => b.score - a.score);

  // Rising peers: smaller audiences than most of the crate, but strong overlap.
  const withFans = rows.filter((r) => r.fans != null).map((r) => r.fans).sort((a, b) => a - b);
  const cutoff = withFans.length ? withFans[Math.floor(withFans.length / 3)] : 0;
  const scores = rows.map((r) => r.score).sort((a, b) => a - b);
  const medianScore = scores.length ? scores[Math.floor(scores.length / 2)] : 0;
  rows.forEach((r) => { r.rising = r.fans != null && r.fans <= cutoff && r.score >= medianScore; });

  // Themes.
  const sceneGroups = new Map();
  const moodGroups = new Map();
  rows.forEach((r) => {
    if (r.scene) {
      const g = sceneGroups.get(r.scene.town) || [];
      g.push(r);
      sceneGroups.set(r.scene.town, g);
    }
    if (r.moodTag) {
      const g = moodGroups.get(r.moodTag) || [];
      g.push(r);
      moodGroups.set(r.moodTag, g);
    }
  });
  const themes = [];
  [...sceneGroups.entries()].sort((a, b) => b[1].length - a[1].length).forEach(([town, list]) => {
    themes.push({ id: 'scene', title: 'Same scene', sub: `${town}, like ${scenes.get(norm(town)).with}`, rows: list });
  });
  [...moodGroups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3).forEach(([tag, list]) => {
    themes.push({ id: 'mood', title: 'Same mood', sub: `${vibeFor(tag)} (${tag})`, rows: list });
  });
  const rising = rows.filter((r) => r.rising);
  if (rising.length) themes.push({ id: 'rising', title: 'Rising peers', sub: 'Smaller audiences than most of the crate, strong fan overlap', rows: rising });
  const placed = new Set(themes.flatMap((t) => t.rows.map((r) => r.key)));
  const rest = rows.filter((r) => !placed.has(r.key));
  if (rest.length) themes.push({ id: 'wild', title: 'Wildcards', sub: 'Fans overlap, but no shared scene or sound tag found yet', rows: rest });

  // One theme per record for coloring the crate.
  const themeOf = new Map();
  themes.forEach((t) => t.rows.forEach((r) => { if (!themeOf.has(r.key)) themeOf.set(r.key, t.id); }));

  return { rows, themes, themeOf, centerProfile: cProf };
}
