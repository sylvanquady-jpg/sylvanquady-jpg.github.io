import { searchArtists, GENRES } from './deezer.js';
import { buildCrate, tracklist, previewFor, resolveToDeezer, nameCandidates } from './crate.js';
import { createCrate } from './graph.js';
import * as audio from './audio.js';
import { norm } from './listenbrainz.js';
import { mbProfile, loadVibes } from './tags.js';
import { buildBreakdown } from './breakdown.js';
import { loadMembers, saveMembers, memberData, buildMatrix, METRICS } from './matrix.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n.toLocaleString());

const SUGGESTIONS = ['Neek', 'redveil', 'Veeze', 'Astrus', 'Sha Crow', 'Larry June'];

const state = {
  model: null,
  trail: [],         // [{id, name, genre, peers}]
  selected: null,
  tracks: [],
  loadToken: 0,
  profiles: new Map(),
  breakdown: null,
  mode: initialMode(),
  view: 'crate',            // 'crate' | 'matrix'
  members: loadMembers(),   // [{id, genre, name}]
  metric: 'overall',
  matrix: null,
  matrixToken: 0,
};

function initialMode() {
  const m = new URLSearchParams(location.hash.slice(1)).get('m') || localStorage.getItem('musicmap.mode');
  return m === 'explore' ? 'explore' : 'analyze';
}

// ---------- crate ----------
const crate = createCrate($('#crate'), {
  onHover: async (d) => {
    if (!audio.isEnabled() || matchMedia('(hover: none)').matches) return;
    const p = await previewFor(d);
    if (p) audio.play(p.url, d.key);
  },
  onLeave: (d) => {
    if (matchMedia('(hover: none)').matches) return;
    if (audio.playingKey() === d.key) audio.stop();
  },
  onSelect: (d) => {
    if (d.role === 'center' && state.view === 'crate') { openTab('tracks'); flipSleeve(); return; }
    selectRecord(d);
  },
  onDig: (d) => dig(d),
});

audio.onChange(({ enabled, playing }) => {
  const btn = $('#sound');
  btn.setAttribute('aria-pressed', String(audio.isEnabled()));
  btn.querySelector('.sound-label').textContent = audio.isEnabled() ? 'Sound on' : 'Sound off';
  crate.setPlaying(playing ?? null);
  document.querySelectorAll('[data-play-key]').forEach((el) => {
    el.classList.toggle('is-playing', el.dataset.playKey === playing);
  });
  if (enabled === undefined) return;
});

window.addEventListener('pointerdown', () => audio.enable(), { once: true });
$('#sound').addEventListener('click', (e) => {
  e.stopPropagation();
  if (audio.isEnabled()) audio.disable(); else audio.enable();
});

window.addEventListener('resize', () => crate.resize());


// ---------- URL state ----------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get('x')) {
    const members = p.get('x').split(',').map((t) => {
      const [id, g] = t.split('.');
      return { id: Number(id), genre: g ? Number(g) : null, name: '' };
    }).filter((m) => m.id);
    return { matrix: members, metric: p.get('d') || 'overall' };
  }
  const id = Number(p.get('a'));
  if (!id) return null;
  return {
    id,
    genre: p.get('g') ? Number(p.get('g')) : null,
    peers: (p.get('p') || '').split(',').map(Number).filter(Boolean),
  };
}

function writeHash(s) {
  const p = new URLSearchParams();
  p.set('a', s.id);
  if (s.genre != null) p.set('g', s.genre);
  if (s.peers.length) p.set('p', s.peers.join(','));
  if (state.mode === 'explore') p.set('m', 'explore');
  const h = `#${p.toString()}`;
  if (location.hash !== h) history.replaceState(null, '', h);
}

// ---------- loading ----------
async function load(s, { pushTrail = false } = {}) {
  const token = ++state.loadToken;
  leaveMatrix();
  writeHash(s);
  audio.stop();
  setSelected(null);
  showStatus('Pulling the record…');
  $('#landing').hidden = true;
  try {
    const model = await buildCrate({
      centerId: s.id,
      genre: s.genre,
      peerIds: s.peers,
      onProgress: (msg) => { if (token === state.loadToken) showStatus(msg); },
    });
    if (token !== state.loadToken) return;
    state.model = model;
    const entry = { id: s.id, name: model.artist.name, genre: s.genre, peers: s.peers };
    if (pushTrail) state.trail.push(entry);
    else if (state.trail.length) state.trail[state.trail.length - 1] = entry;
    else state.trail.push(entry);
    renderTrail();
    state.profiles = new Map();
    state.breakdown = null;
    crate.render(model);
    renderNotes(model);
    loadProfiles(model, token);
    document.title = `${model.artist.name} — MusicMap`;
    hideStatus();
    if (model.nodes.length <= 1 + model.peers.length && !model.peers.length) {
      showEmpty(model);
    } else {
      $('#empty').hidden = true;
    }
    state.tracks = await tracklist(s.id, model.albums, model.genre, model.mix.mixed);
    if (token === state.loadToken) renderTracks(model);
  } catch (err) {
    if (token !== state.loadToken) return;
    showStatus(`Couldn\u2019t load that record (${esc(err.message)}). Try again in a moment.`, true);
  }
}

function current() { return state.trail[state.trail.length - 1]; }

function dig(node) {
  resolveToDeezer(node).then((n) => {
    if (!n.dzId) { toast(`Couldn\u2019t find ${n.name} on Deezer to dig into.`); return; }
    chooseArtist([n.dzId], { pushTrail: true });
  });
}

// When a name belongs to more than one artist (separate profiles, or one
// profile mixing several), ask which one was meant before loading. The
// most-streamed option is listed first and is used if the pop-up is closed.
async function chooseArtist(ids, { pushTrail = false } = {}) {
  showStatus('Checking who goes by that name…');
  let cands = [];
  try { cands = await nameCandidates(ids); } catch { cands = []; }
  hideStatus();
  if (cands.length <= 1) {
    const c = cands[0];
    load({ id: c ? c.id : ids[0], genre: c ? c.genre : null, peers: [] }, { pushTrail });
    return;
  }
  const pick = await pickerDialog(cands);
  load({ id: pick.id, genre: pick.genre, peers: [] }, { pushTrail });
}

function pickerDialog(cands) {
  return new Promise((resolve) => {
    const dlg = $('#picker');
    const name = cands[0].name;
    dlg.querySelector('#picker-sub').textContent = `More than one artist goes by \u201c${name}\u201d. Pick one to start digging.`;
    const list = dlg.querySelector('#picker-list');
    list.innerHTML = cands.map((c, i) => `
      <li><button type="button" class="pick" data-i="${i}">
        <span class="pick-art">${c.picture ? `<img src="${esc(c.picture)}" alt="">` : ''}</span>
        <span class="pick-body">
          <span class="pick-name">${esc(c.name)}${c.genreName ? ` <span class="pick-genre">${esc(c.genreName)}</span>` : ''}${i === 0 ? ' <span class="pick-top">Most streamed</span>' : ''}</span>
          ${c.topTrack ? `<span class="pick-meta">Top song: \u201c${esc(c.topTrack)}\u201d</span>` : ''}
          <span class="pick-meta">${c.fans != null ? `${fmt(c.fans)} Deezer fans` : `${c.releases} releases on a shared profile`}</span>
        </span>
      </button></li>`).join('');
    let done = false;
    const finish = (i) => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      resolve(cands[i]);
    };
    list.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => finish(Number(b.dataset.i))));
    dlg.addEventListener('close', () => finish(0), { once: true });
    dlg.showModal();
    list.querySelector('[data-i="0"]').focus();
  });
}

function setPeers(peers) {
  const c = current();
  load({ id: c.id, genre: c.genre, peers });
}

// ---------- status / empty / toast ----------
function showStatus(msg, isError = false) {
  const el = $('#status');
  el.hidden = false;
  el.classList.toggle('is-error', isError);
  el.innerHTML = isError ? msg : `<span class="mini-record" aria-hidden="true"></span>${esc(msg)}`;
}
function hideStatus() { $('#status').hidden = true; }

function showEmpty(model) {
  const el = $('#empty');
  el.hidden = false;
  const name = esc(model.artist.name);
  el.innerHTML = `
    <h2>The crate is empty for ${name}</h2>
    <p>${model.dropped ? `Deezer\u2019s related artists for this profile didn\u2019t match ${name}\u2019s ${esc(GENRES[model.genre] || '')} releases (${model.dropped} filtered out), which usually means several artists share the name.` : 'Deezer has no related artists for this profile yet.'}</p>
    <p><strong>Add a peer you know</strong>, an artist with a similar sound, and the crate fills with their neighbors. Records shared by several peers rise to the top.</p>
    <button class="btn" type="button" data-focus-peer>Add a peer</button>`;
  el.querySelector('[data-focus-peer]').addEventListener('click', () => { openTab('notes'); $('#peer-search').focus(); });
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

// ---------- trail ----------
function renderTrail() {
  const el = $('#trail');
  el.innerHTML = state.trail.map((t, i) => {
    const last = i === state.trail.length - 1;
    return `${i ? '<span class="trail-sep" aria-hidden="true">→</span>' : ''}<button type="button" class="trail-step${last ? ' is-current' : ''}" data-step="${i}" ${last ? 'aria-current="step"' : ''}>${esc(t.name)}</button>`;
  }).join('');
  el.hidden = state.trail.length === 0;
  el.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.step);
    if (i === state.trail.length - 1) return;
    const step = state.trail[i];
    state.trail = state.trail.slice(0, i + 1);
    load(step);
  }));
}

// ---------- selected record card ----------
function setSelected(d) {
  state.selected = d;
  crate.setSelected(d ? d.key : null);
  const card = $('#card');
  if (!d) { card.hidden = true; return; }
  const c = current();
  const isPeer = d.role === 'peer';
  const src = [...(d.sources || [])].filter((x) => x !== 'peer');
  card.hidden = false;
  card.innerHTML = `
    <div class="card-art">${d.picture ? `<img src="${esc(d.picture)}" alt="">` : `<span>${esc((d.name || '?')[0])}</span>`}</div>
    <div class="card-body">
      <div class="card-name">${esc(d.name)}${d.role === 'member' ? ' <span class="mx-tag">in your matrix</span>' : ''}</div>
      <div class="card-meta">
        ${d.fans != null ? `<span>${fmt(d.fans)} Deezer fans <span class="tier tier-m" title="Measured: from Deezer">M</span></span>` : ''}
        ${d.shared > 1 ? `<span>${state.view === 'matrix' ? `bridge between ${d.shared} matrix artists` : `shared by ${d.shared} of your anchors`}</span>` : ''}
        ${src.length ? `<span>via ${src.map((s) => (s === 'listenbrainz' ? 'ListenBrainz' : 'Deezer')).join(' + ')}</span>` : ''}
      </div>
      <div class="card-actions">
        <button type="button" class="btn btn-ghost" data-act="play" data-play-key="${esc(d.key)}">▶ Preview</button>
        <button type="button" class="btn" data-act="dig">Dig into ▸</button>
        ${state.view === 'crate' && d.role !== 'center' ? `<button type="button" class="btn btn-ghost" data-act="peer">${isPeer ? '− Remove peer' : '+ Add as peer'}</button>` : ''}
        ${matrixButton(d)}
      </div>
    </div>
    <button type="button" class="card-close" aria-label="Close">×</button>`;
  card.querySelector('.card-close').addEventListener('click', () => setSelected(null));
  card.querySelector('[data-act="dig"]').addEventListener('click', () => {
    if (d.role === 'member') { load({ id: d.dzId, genre: d.memberGenre ?? null, peers: [] }, { pushTrail: true }); return; }
    if (d.role === 'center') { leaveMatrix(true); return; }
    dig(d);
  });
  card.querySelector('[data-act="play"]').addEventListener('click', async () => {
    audio.enable();
    if (audio.playingKey() === d.key) { audio.stop(); return; }
    const p = await previewFor(d);
    if (p) audio.play(p.url, d.key); else toast('No preview available for this artist.');
  });
  wireMatrixButton(card, d);
  card.querySelector('[data-act="peer"]')?.addEventListener('click', async () => {
    if (isPeer) { setPeers(c.peers.filter((p) => p !== d.dzId)); return; }
    const n = await resolveToDeezer(d);
    if (!n.dzId) { toast(`Couldn\u2019t find ${n.name} on Deezer.`); return; }
    if (!c.peers.includes(n.dzId)) setPeers([...c.peers, n.dzId]);
  });
}

function selectRecord(d) {
  setSelected(d);
  if (matchMedia('(hover: none)').matches && audio.isEnabled()) {
    previewFor(d).then((p) => { if (p) audio.play(p.url, d.key); });
  }
}

// ---------- sleeve panel ----------
function openTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('.tabpanel').forEach((p) => { p.hidden = p.id !== `panel-${name}`; });
  document.body.classList.add('sleeve-open');
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => openTab(t.dataset.tab)));
$('#sleeve-toggle').addEventListener('click', () => document.body.classList.toggle('sleeve-open'));

function flipSleeve() {
  const s = $('#sleeve');
  s.classList.remove('flip');
  void s.offsetWidth;
  s.classList.add('flip');
}

function tier(t, title) {
  const map = { M: 'Measured', E: 'Estimated', I: 'Inferred' };
  return `<span class="tier tier-${t.toLowerCase()}" title="${esc(map[t])}: ${esc(title)}">${t}</span>`;
}

function renderNotes(model) {
  const a = model.artist;
  const mixBars = model.mix.mix.slice(0, 4).map((g) => `
    <div class="bar-row"><span>${esc(g.name)}</span><span class="bar"><span style="width:${Math.round(g.share * 100)}%"></span></span><span>${Math.round(g.share * 100)}%</span></div>`).join('');
  const genreChips = model.mix.mixed ? `
    <div class="warn">
      <strong>Shared name.</strong> This Deezer profile mixes releases across genres, which usually means several artists named ${esc(a.name)} share it.
      ${model.chosenBy === 'user' ? 'Showing the one you picked.' : `Showing the most-streamed one by default (${esc(GENRES[model.genre] || '')}, ranked by Deezer plays ${tier('E', 'Deezer track popularity, summed by genre')}).`} Switch:
      <div class="chips">${model.mix.mix.filter((g) => g.share >= 0.12).map((g) => `<button type="button" class="chip${g.id === model.genre ? ' is-on' : ''}" data-genre="${g.id}">${esc(g.name)}</button>`).join('')}</div>
    </div>` : '';
  const peers = model.peers.map((p) => `<span class="chip is-peer">${esc(p.name)}<button type="button" aria-label="Remove ${esc(p.name)}" data-remove-peer="${p.dzId}">×</button></span>`).join('');

  $('#panel-notes').innerHTML = `
    <header class="notes-head">
      ${a.picture_medium ? `<img src="${esc(a.picture_medium)}" alt="" class="notes-art">` : ''}
      <div>
        <p class="eyebrow">On the turntable</p>
        <h2>${esc(a.name)}</h2>
        <p class="notes-sub">${fmt(a.nb_fan)} Deezer fans ${tier('M', 'Deezer artist profile')} · ${(model.albums.total ?? model.mix.total).toLocaleString()} releases</p>
        ${matrixButton(model.center)}
      </div>
    </header>
    ${genreChips}
    <section>
      <h3>Sound profile</h3>
      <p class="hint">Genre mix of releases on this profile ${tier('M', 'Deezer release genres')}</p>
      ${mixBars || '<p class="hint">No genre data.</p>'}
    </section>
    <section>
      <h3>Benchmark peers</h3>
      <p class="hint">Add artists you know sound similar. Their crates merge with this one, and records shared between anchors rank higher.</p>
      <div class="chips">${peers || '<span class="hint">No peers yet.</span>'}</div>
      <div class="search-wrap">
        <label class="sr-only" for="peer-search">Add a peer artist</label>
        <input id="peer-search" type="search" placeholder="+ Add a peer artist" autocomplete="off">
        <ul class="results" id="peer-results" role="listbox" hidden></ul>
      </div>
    </section>
    <section>
      <h3 id="breakdown-title">Fans also gravitate toward</h3>
      <div id="breakdown"></div>
    </section>
    <section class="coming">
      <h3>Coming next in the liner notes</h3>
      <p class="hint">The paste box for Spotify cities (which also unlocks shared listener cities here), then Confirmed / Predicted / Longshot markets, the tour routing map, market mirroring, stickiness, personas and what-next moves.</p>
    </section>
    <footer class="credits">
      <p><strong>Credits</strong> · Data: Deezer API, MusicBrainz, ListenBrainz (CC0). ${tier('M', 'measured')} Measured · ${tier('E', 'estimated')} Estimated · ${tier('I', 'inferred')} Inferred</p>
    </footer>`;

  $('#panel-notes').querySelectorAll('[data-genre]').forEach((b) => b.addEventListener('click', () => {
    const c = current();
    load({ id: c.id, genre: Number(b.dataset.genre), peers: c.peers });
  }));
  $('#panel-notes').querySelectorAll('[data-remove-peer]').forEach((b) => b.addEventListener('click', () => {
    setPeers(current().peers.filter((p) => p !== Number(b.dataset.removePeer)));
  }));
  renderBreakdown();
  wireMatrixButton($('#panel-notes .notes-head'), model.center);

  attachSearch($('#peer-search'), $('#peer-results'), (artist) => {
    const c = current();
    if (artist.id === c.id || c.peers.includes(artist.id)) return;
    setPeers([...c.peers, artist.id]);
  });
}

function renderTracks(model) {
  const t = state.tracks;
  const side = (list, label, offset) => `
    <h3 class="side">${label}</h3>
    <ol class="tracks" start="${offset + 1}">
      ${list.map((x) => `
        <li>
          <button type="button" class="track-play" data-play-key="track:${x.id}" data-track="${x.id}" ${x.preview ? '' : 'disabled'} aria-label="Preview ${esc(x.title)}">▶</button>
          <span class="track-title">${esc(x.title)}</span>
          <span class="track-album">${esc(x.album ? x.album.title : '')}</span>
        </li>`).join('')}
    </ol>`;
  $('#panel-tracks').innerHTML = t.length ? `
    <p class="eyebrow">${esc(model.artist.name)} · most played on Deezer</p>
    ${side(t.slice(0, 5), 'Side A', 0)}
    ${t.length > 5 ? side(t.slice(5, 10), 'Side B', 5) : ''}
    <p class="hint">Song-by-song comparisons (like your peer picks per track) come with the liner-notes engine.</p>`
    : '<p class="hint">No tracks found for this profile.</p>';
  $('#panel-tracks').querySelectorAll('[data-track]').forEach((b) => b.addEventListener('click', () => {
    audio.enable();
    const tr = t.find((x) => String(x.id) === b.dataset.track);
    const key = `track:${tr.id}`;
    if (audio.playingKey() === key) audio.stop(); else audio.play(tr.preview, key);
  }));
}

// ---------- analyze / explore ----------
function setMode(mode) {
  state.mode = mode;
  localStorage.setItem('musicmap.mode', mode);
  document.body.dataset.mode = mode;
  document.querySelectorAll('[data-mode]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    b.tabIndex = b.dataset.mode === mode ? 0 : -1;
  });
  const c = current();
  if (c && state.view === 'crate') writeHash(c);
  if (state.view === 'crate') renderBreakdown();
}
document.querySelectorAll('[data-mode]').forEach((b) => {
  b.addEventListener('click', () => setMode(b.dataset.mode));
  b.addEventListener('keydown', (e) => {
    if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      const next = state.mode === 'analyze' ? 'explore' : 'analyze';
      setMode(next);
      document.querySelector(`[data-mode="${next}"]`).focus();
    }
  });
});

// Look up sound tags + hometown for the anchors first, then the records in
// overlap order, re-rendering the breakdown as results arrive.
async function loadProfiles(model, token) {
  const anchors = [model.center, ...model.peers];
  const records = model.nodes.filter((n) => n.role === 'record')
    .sort((a, b) => b.score - a.score).slice(0, 24);
  const queue = [...anchors, ...records];
  state.profileProgress = { done: 0, total: queue.length };
  renderBreakdown();
  await loadVibes();
  let pending;
  const schedule = () => {
    if (pending) return;
    pending = setTimeout(() => { pending = null; if (token === state.loadToken) renderBreakdown(); }, 350);
  };
  for (const n of queue) {
    if (token !== state.loadToken) return;
    const p = await mbProfile(n.name, model.genre).catch(() => null);
    if (token !== state.loadToken) return;
    state.profiles.set(n.key, p);
    state.profileProgress = { done: state.profiles.size, total: queue.length };
    schedule();
  }
}

function renderBreakdown() {
  const el = $('#breakdown');
  const model = state.model;
  if (!el || !model) return;
  const bd = buildBreakdown(model, state.profiles);
  state.breakdown = bd;
  crate.annotate({
    mode: state.mode,
    scores: new Map(bd.rows.map((r) => [r.key, r.score])),
    themeOf: bd.themeOf,
  });
  const prog = state.profileProgress && state.profileProgress.done < state.profileProgress.total
    ? `<p class="hint loading-tags"><span class="mini-record" aria-hidden="true"></span> Reading sound tags… ${state.profileProgress.done}/${state.profileProgress.total}</p>` : '';
  if (!bd.rows.length) {
    el.innerHTML = '<p class="hint">Nothing in the crate yet. Add a peer to fill it.</p>';
    return;
  }
  const why = (r) => {
    const lines = [];
    if (r.sharedVibes.length) lines.push(`<li><b>Shared sound</b> ${esc(r.sharedVibes.join(' · '))} ${tier('I', 'from shared MusicBrainz tags, described with MusicMap’s vibe table')}</li>`);
    else if (r.ownVibes.length) lines.push(`<li><b>Their sound</b> ${esc(r.ownVibes.join(' · '))} ${tier('I', 'from MusicBrainz tags, described with MusicMap’s vibe table')}</li>`);
    if (r.sharedTags.length) lines.push(`<li><b>Shared tags</b> ${r.sharedTags.map((t) => `<span class="tagchip">${esc(t)}</span>`).join('')}${r.sharedWith ? ` <span class="muted">with ${esc(r.sharedWith)}</span>` : ''} ${tier('M', 'MusicBrainz community tags')}</li>`);
    else if (r.ownTags.length) lines.push(`<li><b>Tags</b> ${r.ownTags.map((t) => `<span class="tagchip">${esc(t)}</span>`).join('')} ${tier('M', 'MusicBrainz community tags')}</li>`);
    if (r.scene) lines.push(`<li><b>Shared scene</b> ${esc(r.scene.town)}, like ${esc(r.scene.with)} ${tier('M', 'MusicBrainz hometown (begin area)')}</li>`);
    else if (r.hometown) lines.push(`<li><b>From</b> ${esc(r.hometown)} ${tier('M', 'MusicBrainz hometown (begin area)')}</li>`);
    if (!lines.length) lines.push(`<li class="muted">${r.busy ? 'MusicBrainz was busy, so no tags this time. Reload to retry.' : r.loaded ? 'No sound tags on MusicBrainz yet.' : 'Reading tags…'}</li>`);
    return `<ul class="why">${lines.join('')}</ul>`;
  };
  const row = (r, { showScore }) => `
    <li class="bd-row">
      <div class="bd-head">
        <button type="button" class="bd-name" data-node="${esc(r.key)}">${esc(r.name)}</button>
        ${showScore ? `<span class="overlap" title="Overlap strength (Estimated): shared anchors, related-artist rank, and source agreement"><span class="overlap-bar"><span style="width:${r.score}%"></span></span>${r.score}</span>` : (r.rising ? '<span class="badge badge-rising">rising</span>' : '')}
      </div>
      ${why(r)}
    </li>`;

  if (state.mode === 'analyze') {
    $('#breakdown-title').textContent = 'Fans also gravitate toward · by overlap';
    el.innerHTML = `
      <p class="hint">Ranked by overlap strength ${tier('E', 'shared anchors 55%, Deezer related rank 30%, Deezer + ListenBrainz agreement 15%')} out of 100. Shared listener cities arrive with the paste box. ${model.lb ? `ListenBrainz confirmed (${model.lb.overlap} names agree with Deezer).` : ''}</p>
      ${prog}
      <ol class="bd-list">${bd.rows.slice(0, 15).map((r) => row(r, { showScore: true })).join('')}</ol>`;
  } else {
    $('#breakdown-title').textContent = 'Fans also gravitate toward · by theme';
    el.innerHTML = `
      <p class="hint">Grouped by scene, mood and momentum. An artist can sit in more than one theme.</p>
      ${prog}
      ${bd.themes.map((t) => `
        <div class="theme theme-${t.id}">
          <h4><span class="theme-dot" aria-hidden="true"></span>${esc(t.title)} <span class="theme-sub">${esc(t.sub)}</span></h4>
          <ol class="bd-list">${t.rows.slice(0, 8).map((r) => row(r, { showScore: false })).join('')}</ol>
        </div>`).join('')}`;
  }
  el.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('click', () => {
    const n = model.nodes.find((x) => x.key === b.dataset.node);
    if (n) selectRecord(n);
  }));
}

// ---------- matrix builder ----------
// Artists join only through an explicit "+ Add to matrix" button, never by a
// plain click on a record.
const memberKey = (m) => `${m.id}.${m.genre ?? ''}`;

function isMember(d) {
  if (!d || !d.dzId) return false;
  if (d.role === 'member') return true;
  return state.members.some((m) => m.id === d.dzId);
}

function matrixButton(d) {
  if (!d || d.role === 'peer' && !d.dzId && !d.name) return '';
  const inIt = isMember(d);
  return `<button type="button" class="btn ${inIt ? 'btn-ghost' : 'btn-add-matrix'}" data-act="matrix">${inIt ? '− Remove from matrix' : '+ Add to matrix'}</button>`;
}

function wireMatrixButton(root, d) {
  const b = root && root.querySelector('[data-act="matrix"]');
  if (!b) return;
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (isMember(d)) { removeMember(d.dzId); return; }
    b.disabled = true;
    await addToMatrix(d);
    b.disabled = false;
  });
}

async function addToMatrix(d) {
  let id; let genre = null;
  if (d.role === 'center' && state.model && d.key === state.model.center.key) {
    // Already resolved: use the artist (and shared-name slice) on screen.
    id = d.dzId;
    genre = state.model.mix.mixed ? state.model.genre : null;
  } else {
    const n = await resolveToDeezer(d);
    if (!n.dzId) { toast(`Couldn\u2019t find ${n.name} on Deezer.`); return; }
    // Same shared-name rule as digging in: ask when a name is shared.
    let cands = [];
    try { cands = await nameCandidates([n.dzId]); } catch { cands = []; }
    const pick = cands.length > 1 ? await pickerDialog(cands) : cands[0];
    id = pick ? pick.id : n.dzId;
    genre = pick && cands.length > 1 ? pick.genre : null;
  }
  if (state.members.some((m) => m.id === id)) { toast(`${d.name} is already in your matrix.`); return; }
  state.members = [...state.members, { id, genre, name: d.name }];
  saveMembers(state.members);
  updateMatrixCount(true);
  toast(`Added ${d.name} to your matrix (${state.members.length}).`);
  refreshButtons();
  if (state.view === 'matrix') renderMatrixView();
}

function removeMember(id) {
  const m = state.members.find((x) => x.id === id);
  state.members = state.members.filter((x) => x.id !== id);
  saveMembers(state.members);
  updateMatrixCount();
  if (m) toast(`Removed ${m.name || 'that artist'} from your matrix.`);
  if (state.view === 'matrix') { setSelected(null); renderMatrixView(); } else refreshButtons();
}

function refreshButtons() {
  if (state.selected) setSelected(state.selected);
  if (state.view === 'crate' && state.model) {
    const head = $('#panel-notes .notes-head');
    const old = head && head.querySelector('[data-act="matrix"]');
    if (old) {
      old.outerHTML = matrixButton(state.model.center);
      wireMatrixButton(head, state.model.center);
    }
  }
}

function updateMatrixCount(bump = false) {
  const c = $('#matrix-count');
  c.textContent = state.members.length;
  if (bump) { c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump'); }
}

$('#matrix-btn').addEventListener('click', () => {
  if (state.view === 'matrix') leaveMatrix(true); else openMatrix();
});

function openMatrix() {
  state.view = 'matrix';
  state.loadToken++; // stop crate loading
  audio.stop();
  setSelected(null);
  document.body.dataset.view = 'matrix';
  $('#matrix-btn').setAttribute('aria-pressed', 'true');
  $('#landing').hidden = true;
  $('#empty').hidden = true;
  openTab('notes');
  renderMatrixView();
}

// Back to the crate. With restore, re-show the last record on the turntable.
function leaveMatrix(restore = false) {
  if (state.view !== 'matrix') return;
  state.view = 'crate';
  state.matrixToken++;
  delete document.body.dataset.view;
  $('#matrix-btn').setAttribute('aria-pressed', 'false');
  hideStatus();
  setSelected(null);
  if (!restore) return;
  const c = current();
  if (c) load(c);
  else {
    crate.render({ nodes: [], links: [] });
    $('#panel-notes').innerHTML = '<p class="hint">Liner notes appear once a record is on the turntable.</p>';
    $('#landing').hidden = false;
    history.replaceState(null, '', location.pathname);
  }
}

function writeMatrixHash() {
  const p = new URLSearchParams();
  p.set('x', state.members.map((m) => (m.genre != null ? `${m.id}.${m.genre}` : `${m.id}`)).join(','));
  if (state.metric !== 'overall') p.set('d', state.metric);
  history.replaceState(null, '', `#${p.toString().replace(/%2C/g, ',')}`);
}

async function renderMatrixView() {
  const token = ++state.matrixToken;
  writeMatrixHash();
  document.title = 'Your matrix — MusicMap';
  if (!state.members.length) {
    crate.render({ nodes: [], links: [] });
    state.matrix = null;
    renderMatrixNotes([]);
    showMatrixEmpty();
    return;
  }
  $('#empty').hidden = true;
  let done = 0;
  showStatus(`Building your matrix… 0/${state.members.length}`);
  const datas = await Promise.all(state.members.map((m) => memberData(m).then((d) => {
    done++;
    if (token === state.matrixToken) showStatus(`Building your matrix… ${done}/${state.members.length}`);
    return d;
  }).catch(() => null)));
  if (token !== state.matrixToken) return;
  hideStatus();
  const ok = [];
  datas.forEach((d, i) => {
    if (!d) return;
    const m = state.members[i];
    if (!m.name) m.name = d.crate.artist.name;
    d.member = m;
    ok.push(d);
  });
  saveMembers(state.members);
  const mx = buildMatrix(ok, state.metric);
  mx.nodes.forEach((n) => {
    if (n.role === 'member') n.memberGenre = ok[n.memberIndex].member.genre;
  });
  state.matrix = { ...mx, datas: ok };
  crate.renderMatrix(mx);
  renderMatrixNotes(ok, mx);
}

function showMatrixEmpty() {
  const el = $('#empty');
  el.hidden = false;
  el.innerHTML = `
    <h2>Your matrix is empty</h2>
    <p>Dig into any artist, then press <strong>+ Add to matrix</strong> on their liner notes or on any record\u2019s card. Each artist you add gets the full dig-in treatment, and the matrix places them so the distance between two artists shows how different they are.</p>
    <button class="btn" type="button" data-back>Back to digging</button>`;
  el.querySelector('[data-back]').addEventListener('click', () => leaveMatrix(true));
}

function renderMatrixNotes(datas, mx) {
  const el = $('#panel-notes');
  const metricChips = METRICS.map((m) => `<button type="button" class="chip${m.id === state.metric ? ' is-on' : ''}" data-metric="${m.id}">${esc(m.label)}</button>`).join('');
  const members = state.members.map((m) => `<span class="chip is-peer">${esc(m.name || `Artist ${m.id}`)}<button type="button" aria-label="Remove ${esc(m.name)} from the matrix" data-remove-member="${m.id}">×</button></span>`).join('');
  const short = (name) => esc(name.length > 10 ? `${name.slice(0, 9)}…` : name);
  let grid = '';
  if (mx && datas.length > 1) {
    const names = datas.map((d) => d.crate.artist.name);
    const cell = (i, j) => {
      if (i === j) return '<td class="mx-self">—</td>';
      const c = Math.round(100 * (1 - mx.dist[i][j]));
      const det = mx.detail[i][j];
      if (state.metric !== 'overall' && det[state.metric] == null) {
        return `<td class="mx-na" title="${esc(`${names[i]} ↔ ${names[j]}: not enough ${state.metric} data (usually no MusicBrainz tags yet), so overall style is used to place them`)}">?</td>`;
      }
      const part = (k) => (det[k] == null ? 'n/a' : Math.round(100 * (1 - det[k])));
      const tip = `${names[i]} ↔ ${names[j]}: overall ${part('overall')}, vibe ${part('vibe')}, genre ${part('genre')}, fanbase ${part('fanbase')}${det.direct ? ' (in each other\u2019s crates)' : ''}`;
      return `<td style="--c:${c}"${c >= 60 ? ' class="hot"' : ''} title="${esc(tip)}">${c}</td>`;
    };
    grid = `
      <div class="mx-grid-wrap">
        <table class="mx-grid">
          <thead><tr><th></th>${names.map((n) => `<th scope="col" title="${esc(n)}">${short(n)}</th>`).join('')}</tr></thead>
          <tbody>${names.map((n, i) => `<tr><th scope="row" title="${esc(n)}">${short(n)}</th>${names.map((_, j) => cell(i, j)).join('')}</tr>`).join('')}</tbody>
        </table>
      </div>`;
  }
  const closest = mx && mx.pairs.length ? [...mx.pairs].sort((a, b) => b.closeness - a.closeness) : [];
  const nameOf = (k) => (mx.nodes.find((n) => n.key === k) || {}).name || '';
  const reason = (p) => {
    const d = p.detail;
    const bits = [];
    if (d.direct) bits.push('in each other\u2019s crates');
    if (d.fanbase != null && d.fanbase < 0.85) bits.push(`fanbase ${Math.round(100 * (1 - d.fanbase))}`);
    if (d.vibe != null) bits.push(`vibe ${Math.round(100 * (1 - d.vibe))}`);
    if (d.genre != null) bits.push(`genre ${Math.round(100 * (1 - d.genre))}`);
    return bits.join(' · ');
  };
  const pairLine = (p) => `<li><b>${esc(nameOf(p.a))} ↔ ${esc(nameOf(p.b))}</b> <span class="mx-score">${p.closeness}</span><br><span class="muted">${esc(reason(p))}</span></li>`;
  const bridges = mx ? mx.bridges.slice(0, 8).map((b) => `<li><button type="button" class="bd-name" data-node="${esc(b.node.key)}">${esc(b.node.name)}</button> <span class="muted">connects ${b.members.map((k) => esc(nameOf(k))).join(', ')}</span></li>`).join('') : '';
  const metricLabel = METRICS.find((m) => m.id === state.metric).label.toLowerCase();

  el.innerHTML = `
    <header class="notes-head">
      <div>
        <p class="eyebrow">Matrix builder</p>
        <h2>Your matrix</h2>
        <p class="notes-sub">${state.members.length} artist${state.members.length === 1 ? '' : 's'} · distance = difference in ${esc(metricLabel)}</p>
      </div>
    </header>
    <section>
      <h3>Distance by</h3>
      <div class="chips" role="group" aria-label="Distance by">${metricChips}</div>
      <p class="hint">${esc(METRIC_HELP[state.metric])} ${tier('E', 'computed by MusicMap from Deezer and MusicBrainz data')}</p>
    </section>
    <section>
      <h3>Artists in the matrix</h3>
      <div class="chips">${members || '<span class="hint">None yet.</span>'}</div>
      <p class="hint">Add more from any crate with <b>+ Add to matrix</b>. Your matrix is saved in this browser, and the page link shares it.</p>
    </section>
    ${grid ? `<section>
      <h3>Closeness grid</h3>
      <p class="hint">0 = nothing in common, 100 = nearly identical, by ${esc(metricLabel)}. Hover a cell for the full breakdown.</p>
      ${grid}
    </section>` : datas.length === 1 ? '<section><p class="hint">Add a second artist to start measuring distance.</p></section>' : ''}
    ${closest.length ? `<section>
      <h3>Closest pairs</h3>
      <ol class="mx-pairs">${closest.slice(0, 3).map(pairLine).join('')}</ol>
      ${closest.length > 3 ? `<h3>Furthest apart</h3><ol class="mx-pairs">${closest.slice(-2).reverse().map(pairLine).join('')}</ol>` : ''}
    </section>` : ''}
    ${bridges ? `<section>
      <h3>Bridge artists</h3>
      <p class="hint">Records in the crates of two or more of your artists ${tier('E', 'Deezer related artists + ListenBrainz')}. Good candidates for collabs, shared bills and ad targeting.</p>
      <ul class="mx-bridges">${bridges}</ul>
    </section>` : ''}
    <footer class="credits">
      <p><strong>How the distance works</strong> · Vibe: shared MusicBrainz sound tags. Genre: Deezer release genres blended with MusicBrainz genre tags. Fanbase: overlap between the artists\u2019 related-artist crates. Overall: fanbase 35%, vibe 30%, genre 20%, audience size 15%. Positions are a best-fit flat map of all the distances, so with many artists some distances bend a little; the grid holds the exact numbers.</p>
    </footer>`;

  el.querySelectorAll('[data-metric]').forEach((b) => b.addEventListener('click', () => {
    state.metric = b.dataset.metric;
    renderMatrixView();
  }));
  el.querySelectorAll('[data-remove-member]').forEach((b) => b.addEventListener('click', () => removeMember(Number(b.dataset.removeMember))));
  el.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('click', () => {
    const n = mx.nodes.find((x) => x.key === b.dataset.node);
    if (n) selectRecord(n);
  }));
  $('#panel-tracks').innerHTML = '<p class="hint">Open an artist from the matrix (Dig into) to see their tracklist.</p>';
}

const METRIC_HELP = {
  overall: 'Overall style: fanbase overlap, sound, genre and audience size combined.',
  vibe: 'Vibe: how many sound tags (e.g. cloud rap, drill, shoegaze) two artists share.',
  genre: 'Genre: how alike their release genres and genre tags are.',
  fanbase: 'Fanbase: how much their related-artist crates overlap, a stand-in for shared listeners until the paste box adds cities.',
};

// ---------- search ----------
// Rule: artists whose name matches what was typed come first, biggest
// audience first, so Enter without choosing goes to the most-streamed one.
function rankSameName(q, items) {
  const key = norm(q);
  const exact = items.filter((a) => norm(a.name) === key).sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
  const rest = items.filter((a) => norm(a.name) !== key);
  return [...exact, ...rest];
}

function attachSearch(input, list, onPick) {
  let timer;
  let items = [];
  let active = -1;
  const close = () => { list.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); };
  const paint = () => {
    list.innerHTML = items.map((a, i) => `
      <li role="option" id="${list.id}-${i}" aria-selected="${i === active}" data-i="${i}">
        ${a.picture_small ? `<img src="${esc(a.picture_small)}" alt="">` : '<span class="ph"></span>'}
        <span class="r-name">${esc(a.name)}</span><span class="r-fans">${fmt(a.nb_fan)} fans</span>
      </li>`).join('') || '<li class="hint">No matches</li>';
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (active >= 0) input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
    list.querySelectorAll('[data-i]').forEach((li) => li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      pick(items[Number(li.dataset.i)]);
    }));
  };
  const pick = (a, explicit = true) => {
    if (!a) return;
    const q = input.value.trim();
    close();
    input.value = '';
    onPick(a, { explicit, items, q });
  };
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-autocomplete', 'list');
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { close(); return; }
    timer = setTimeout(async () => {
      try { items = rankSameName(q, await searchArtists(q, 8)).slice(0, 6); } catch { items = []; }
      active = -1;
      paint();
    }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); paint(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
    if (e.key === 'Enter') { pick(items[Math.max(0, active)], active >= 0); e.preventDefault(); }
    if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
}

attachSearch($('#search'), $('#search-results'), (a, { explicit, items, q }) => {
  state.trail = [];
  // Picking a row is explicit about the profile; pressing Enter means "this
  // name", so every profile with exactly that name is a candidate.
  const same = explicit ? [] : items.filter((x) => norm(x.name) === norm(q)).slice(0, 3).map((x) => x.id);
  chooseArtist(same.length ? same : [a.id], { pushTrail: true });
});

$('#suggestions').innerHTML = SUGGESTIONS.map((s) => `<button type="button" class="chip" data-suggest="${esc(s)}">${esc(s)}</button>`).join('');
$('#suggestions').querySelectorAll('[data-suggest]').forEach((b) => b.addEventListener('click', () => {
  const input = $('#search');
  input.value = b.dataset.suggest;
  input.focus();
  input.dispatchEvent(new Event('input'));
}));

$('#crate').addEventListener('click', () => setSelected(null));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setSelected(null); });

// ---------- start ----------
setMode(state.mode);
updateMatrixCount();
const initial = readHash();
if (initial && initial.matrix) {
  // A shared matrix link replaces this browser's matrix only if it differs.
  const known = new Map(state.members.map((m) => [memberKey(m), m]));
  state.members = initial.matrix.map((m) => known.get(memberKey(m)) || m);
  state.metric = METRICS.some((m) => m.id === initial.metric) ? initial.metric : 'overall';
  saveMembers(state.members);
  updateMatrixCount();
  openMatrix();
} else if (initial && (initial.genre != null || initial.peers.length)) load(initial, { pushTrail: true });
else if (initial) chooseArtist([initial.id], { pushTrail: true });
else $('#landing').hidden = false;
