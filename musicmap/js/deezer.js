// Deezer public API, called from the browser with JSONP (Deezer sends no CORS
// headers, but supports output=jsonp). No key needed. Requests are queued so we
// stay well under Deezer's limit of 50 requests per 5 seconds.

const BASE = 'https://api.deezer.com';
const MAX_CONCURRENT = 6;
const MIN_GAP_MS = 120;
const TIMEOUT_MS = 12000;

const cache = new Map();
const queue = [];
let active = 0;
let lastStart = 0;
let seq = 0;

function pump() {
  if (active >= MAX_CONCURRENT || queue.length === 0) return;
  const wait = Math.max(0, lastStart + MIN_GAP_MS - Date.now());
  if (wait > 0) { setTimeout(pump, wait); return; }
  const job = queue.shift();
  active++;
  lastStart = Date.now();
  jsonp(job.path)
    .then(job.resolve, job.reject)
    .finally(() => { active--; pump(); });
  pump();
}

function jsonp(path) {
  return new Promise((resolve, reject) => {
    const name = `__dz${Date.now().toString(36)}${seq++}`;
    const sep = path.includes('?') ? '&' : '?';
    const script = document.createElement('script');
    let done = false;
    const cleanup = () => {
      done = true;
      delete window[name];
      script.remove();
    };
    const timer = setTimeout(() => {
      if (!done) { cleanup(); reject(new Error('Deezer timed out')); }
    }, TIMEOUT_MS);
    window[name] = (data) => {
      clearTimeout(timer);
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      clearTimeout(timer);
      if (!done) { cleanup(); reject(new Error('Deezer request failed')); }
    };
    script.src = `${BASE}${path}${sep}output=jsonp&callback=${name}`;
    document.head.appendChild(script);
  });
}

function enqueue(path) {
  return new Promise((resolve, reject) => {
    queue.push({ path, resolve, reject });
    pump();
  });
}

// Fetch a Deezer path, with caching and a retry when Deezer reports its quota.
export async function dz(path, { ttlMs = 30 * 60 * 1000, retries = 2 } = {}) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  for (let attempt = 0; ; attempt++) {
    const data = await enqueue(path);
    if (data && data.error) {
      const quota = data.error.code === 4 || /quota/i.test(data.error.message || '');
      if (quota && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw new Error(data.error.message || 'Deezer error');
    }
    cache.set(path, { at: Date.now(), data });
    return data;
  }
}

export const GENRES = {
  0: 'All', 2: 'African', 16: 'Asian', 65: 'Trad. Mexicano', 67: 'Salsa',
  71: 'Cumbia', 75: 'Brazilian', 81: 'Indian', 84: 'Country', 85: 'Alternative',
  95: 'Kids', 98: 'Classical', 106: 'Electro', 113: 'Dance', 116: 'Rap/Hip Hop',
  122: 'Reggaeton', 129: 'Jazz', 132: 'Pop', 144: 'Reggae', 152: 'Rock',
  153: 'Blues', 165: 'R&B', 169: 'Soul & Funk', 173: 'Films/Games',
  186: 'Christian', 197: 'Latin', 464: 'Metal', 466: 'Folk',
};

// Genres that commonly sit together; used so a rapper's R&B-tagged albums
// don't trigger a "shared name" warning.
const NEIGHBORS = [
  [116, 165, 169],
  [106, 113],
  [152, 85, 464],
  [122, 197, 67, 71, 65],
];

export function genreFamily(id) {
  const fam = NEIGHBORS.find((f) => f.includes(id));
  return fam ? fam[0] : id;
}

export function searchArtists(q, limit = 8) {
  return dz(`/search/artist?q=${encodeURIComponent(q)}&limit=${limit}`).then((d) => d.data || []);
}

export function getArtist(id) { return dz(`/artist/${id}`); }

export function getAlbums(id, limit = 100) {
  return dz(`/artist/${id}/albums?limit=${limit}`).then((d) => {
    const list = d.data || [];
    list.total = d.total ?? list.length;
    return list;
  });
}

export function getTop(id, limit = 10) {
  return dz(`/artist/${id}/top?limit=${limit}`, { ttlMs: 10 * 60 * 1000 }).then((d) => d.data || []);
}

export function getRelated(id, limit = 20) {
  return dz(`/artist/${id}/related?limit=${limit}`).then((d) => d.data || []);
}

// Group an artist's releases by genre family. If more than one family holds a
// real share of releases, the profile may merge several artists with one name.
export function genreMix(albums) {
  const counts = new Map();
  for (const a of albums) {
    if (a.genre_id == null || a.genre_id < 1) continue;
    const fam = genreFamily(a.genre_id);
    counts.set(fam, (counts.get(fam) || 0) + 1);
  }
  const total = [...counts.values()].reduce((s, n) => s + n, 0);
  const mix = [...counts.entries()]
    .map(([id, n]) => ({ id, name: GENRES[id] || `Genre ${id}`, n, share: total ? n / total : 0 }))
    .sort((a, b) => b.n - a.n);
  const significant = mix.filter((g) => g.share >= 0.12 && g.n >= 3);
  return { mix, total, mixed: significant.length > 1 };
}

export async function dominantGenre(artistId) {
  try {
    const albums = await getAlbums(artistId, 12);
    const { mix } = genreMix(albums);
    return mix.length ? mix[0].id : null;
  } catch {
    return null;
  }
}
