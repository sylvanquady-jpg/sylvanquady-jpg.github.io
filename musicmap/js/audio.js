// Needle-drop previews: a short burst of synthesized vinyl crackle, then the
// 30-second Deezer preview fades in. Browsers block sound until the visitor
// interacts with the page, so sound starts "off" until the first click or tap.

let ctx = null;
let enabled = false;
let current = null;
let fadeTimer = null;
let crackleNode = null;
const listeners = new Set();

export function onChange(fn) { listeners.add(fn); }
function emit(state) { listeners.forEach((fn) => fn(state)); }

export function isEnabled() { return enabled; }

export function enable() {
  if (enabled) return;
  enabled = true;
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
  } catch {
    ctx = null;
  }
  emit({ enabled });
}

export function disable() {
  stop();
  enabled = false;
  emit({ enabled });
}

function crackle(duration = 0.45) {
  if (!ctx) return;
  const len = Math.floor(ctx.sampleRate * duration);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    const hiss = (Math.random() * 2 - 1) * 0.015;
    const pop = Math.random() < 0.0009 ? (Math.random() * 2 - 1) * 0.6 : 0;
    d[i] = hiss + pop;
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const filter = ctx.createBiquadFilter();
  filter.type = 'highpass';
  filter.frequency.value = 900;
  const gain = ctx.createGain();
  gain.gain.value = 0.9;
  src.connect(filter).connect(gain).connect(ctx.destination);
  src.start();
  crackleNode = src;
}

export function stop() {
  clearInterval(fadeTimer);
  if (crackleNode) {
    try { crackleNode.stop(); } catch { /* already stopped */ }
    crackleNode = null;
  }
  if (current) {
    const a = current.audio;
    a.pause();
    a.src = '';
    emit({ enabled, playing: null });
  }
  current = null;
}

// key identifies what is playing (e.g. an artist or track id), so callers can
// toggle and highlight the right record.
export function play(url, key, { volume = 0.8 } = {}) {
  if (!enabled || !url) return;
  if (current && current.key === key) return;
  stop();
  crackle();
  const audio = new Audio();
  audio.preload = 'auto';
  audio.volume = 0;
  audio.src = url;
  current = { audio, key };
  emit({ enabled, playing: key });
  setTimeout(() => {
    if (!current || current.audio !== audio) return;
    audio.play().catch(() => {});
    let v = 0;
    fadeTimer = setInterval(() => {
      v = Math.min(volume, v + 0.06);
      audio.volume = v;
      if (v >= volume) clearInterval(fadeTimer);
    }, 60);
  }, 350);
  audio.addEventListener('ended', () => {
    if (current && current.audio === audio) {
      current = null;
      emit({ enabled, playing: null });
    }
  });
}

export function playingKey() { return current ? current.key : null; }
