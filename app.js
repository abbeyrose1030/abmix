// Both mixes play from one clock. Switching only moves the volume,
// so the handoff has no gap and the two files stay in time.

const FADE = 0.005;
const LOOKAHEAD = 0.02;
const LARGE_FILE = 60 * 1024 * 1024;
const AUDIO_EXT = /\.(wav|mp3|m4a|aac|flac|ogg|aiff|aif|caf|webm|mp4)$/i;

const setupEl = document.getElementById('setup');
const listenEl = document.getElementById('listen');
const stage = document.getElementById('stage');
const letter = document.getElementById('letter');
const subtitle = document.getElementById('subtitle');
const track = document.getElementById('track');
const fill = document.getElementById('fill');
const playhead = document.getElementById('playhead');
const elapsedEl = document.getElementById('elapsed');
const totalEl = document.getElementById('total');
const changeBtn = document.getElementById('change');
const playBtn = document.getElementById('play');
const listenBtn = document.getElementById('listenBtn');
const live = document.getElementById('live');

const slots = {
  A: setupEl.querySelector('[data-side="A"]'),
  B: setupEl.querySelector('[data-side="B"]'),
};
const plates = {
  A: listenEl.querySelector('[data-side="A"]'),
  B: listenEl.querySelector('[data-side="B"]'),
};

const state = {
  ctx: null,
  gains: { A: null, B: null },
  gainTarget: { A: 1, B: 0 },
  buffers: { A: null, B: null },
  sources: { A: null, B: null },
  slots: {
    A: emptySlot(),
    B: emptySlot(),
  },
  tokens: { A: 0, B: 0 },
  active: 'A',
  view: 'setup',
  stayOnSetup: false,
  playing: false,
  offset: 0,
  startedAt: 0,
  hasPlayed: false,
  switched: rememberSwitch(),
  scrubbing: false,
  scrubTo: 0,
  wasPlaying: false,
  raf: 0,
  lastMsg: '',
  ignoreState: false,
};

function emptySlot() {
  return { phase: 'empty', fileName: '', message: 'Drop a mix', detail: 'wav, mp3, m4a' };
}

function rememberSwitch() {
  try { return localStorage.getItem('ab-switched') === '1'; }
  catch { return false; }
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function bothReady() {
  return !!(state.buffers.A && state.buffers.B);
}

function duration() {
  return Math.max(state.buffers.A?.duration || 0, state.buffers.B?.duration || 0);
}

function clampTime(t) {
  const end = duration();
  if (!end) return 0;
  return Math.min(Math.max(0, t), end);
}

function position() {
  if (!state.playing || !state.ctx) return state.offset;
  const elapsed = state.ctx.currentTime - state.startedAt;
  if (elapsed < 0) return state.offset;
  return state.offset + elapsed;
}

function shown() {
  return state.scrubbing ? state.scrubTo : clampTime(position());
}

function atEnd() {
  const end = duration();
  return end > 0 && shown() >= end - 0.05;
}

function lengthMismatch() {
  const a = state.buffers.A;
  const b = state.buffers.B;
  if (!a || !b) return false;
  return Math.abs(a.duration - b.duration) > 0.25;
}

function prettyName(name) {
  const base = name.replace(/\.[^.]+$/u, '').replace(/[_]+/g, ' ').trim();
  return base || name;
}

function isAudio(file) {
  return file.type.startsWith('audio/') || file.type === 'video/mp4' || AUDIO_EXT.test(file.name);
}

function fmt(seconds) {
  const s = Math.max(0, Math.floor(seconds + 1e-6));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const rs = String(r).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${rs}` : `${mm}:${rs}`;
}

function coarsePointer() {
  return window.matchMedia('(pointer: coarse)').matches;
}

function ensureContext() {
  try {
    if (!state.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('Audio is not available in this browser.');
      state.ctx = new AC({ latencyHint: 'playback' });
      try {
        if (navigator.audioSession) navigator.audioSession.type = 'playback';
      } catch { /* optional on iOS */ }
      state.gains.A = state.ctx.createGain();
      state.gains.B = state.ctx.createGain();
      state.gains.A.gain.value = state.active === 'A' ? 1 : 0;
      state.gains.B.gain.value = state.active === 'B' ? 1 : 0;
      state.gains.A.connect(state.ctx.destination);
      state.gains.B.connect(state.ctx.destination);
      state.gainTarget = { A: state.active === 'A' ? 1 : 0, B: state.active === 'B' ? 1 : 0 };
      applyAudible(false);
      state.ctx.onstatechange = onContextState;
      bindSession();
    }
    state.ignoreState = true;
    const pending = state.ctx.resume() || Promise.resolve();
    return pending.finally(() => { state.ignoreState = false; });
  } catch (error) {
    state.slots[state.active] = {
      phase: state.slots[state.active].phase === 'ready' ? 'ready' : 'error',
      fileName: state.slots[state.active].fileName,
      message: 'This browser can’t play audio here.',
      detail: error.message || '',
    };
    render();
    return Promise.resolve();
  }
}

function onContextState() {
  if (state.ignoreState || !state.ctx || !state.playing) return;
  if (state.ctx.state === 'suspended' || state.ctx.state === 'interrupted') {
    state.offset = clampTime(position());
    state.playing = false;
    hardStop();
    render();
  }
}

function applyAudible(ramp) {
  if (!state.ctx) return;
  const t = state.ctx.currentTime;
  const next = {
    A: state.active === 'A' ? 1 : 0,
    B: state.active === 'B' ? 1 : 0,
  };
  for (const side of ['A', 'B']) {
    const param = state.gains[side].gain;
    param.cancelScheduledValues(t);
    if (ramp) {
      param.setValueAtTime(state.gainTarget[side], t);
      param.linearRampToValueAtTime(next[side], t + FADE);
    } else {
      param.setValueAtTime(next[side], t);
    }
  }
  state.gainTarget = next;
}

function hardStop() {
  for (const side of ['A', 'B']) {
    const src = state.sources[side];
    if (!src) continue;
    try { src.stop(); } catch { /* already stopped */ }
    try { src.disconnect(); } catch { /* already disconnected */ }
    state.sources[side] = null;
  }
}

function makeSource(side, when, offset) {
  const buffer = state.buffers[side];
  if (!buffer || offset >= buffer.duration) return null;
  const src = state.ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(state.gains[side]);
  src.start(when, offset);
  return src;
}

function begin(offset) {
  ensureContext();
  if (!state.ctx || !bothReady()) return;
  const end = duration();
  offset = Math.min(Math.max(0, offset), Math.max(0, end - 0.001));
  hardStop();
  const when = state.ctx.currentTime + LOOKAHEAD;
  state.offset = offset;
  state.startedAt = when;
  state.playing = true;
  state.hasPlayed = true;
  applyAudible(false);
  state.sources.A = makeSource('A', when, offset);
  state.sources.B = makeSource('B', when, offset);
  tick();
  render();
}

function pause() {
  if (!state.playing) return;
  state.offset = clampTime(position());
  state.playing = false;
  hardStop();
  stopTick();
  render();
}

function switchTo(side) {
  if (!state.buffers[side]) return;
  const changed = state.active !== side;
  state.active = side;
  if (changed) {
    state.switched = true;
    try { localStorage.setItem('ab-switched', '1'); } catch { /* private mode */ }
    try { if (navigator.vibrate) navigator.vibrate(8); } catch { /* unsupported */ }
  }
  if (state.ctx) applyAudible(changed && state.playing);
  render();
}

function stopTick() {
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
}

function tick() {
  stopTick();
  const loop = () => {
    if (!state.playing) return;
    if (!state.scrubbing && position() >= duration() - 0.02) {
      state.offset = duration();
      state.playing = false;
      hardStop();
      stopTick();
      render();
      return;
    }
    renderTime();
    state.raf = requestAnimationFrame(loop);
  };
  state.raf = requestAnimationFrame(loop);
}

function subtitleText() {
  if (lengthMismatch()) return 'These two files are different lengths.';
  if (!state.hasPlayed) return coarsePointer() ? 'Tap to play' : 'Space to play';
  if (state.playing && !state.switched) return coarsePointer() ? 'Tap to switch' : 'Space to switch';
  return '';
}

function renderTime() {
  const t = shown();
  const end = duration();
  elapsedEl.textContent = fmt(t);
  totalEl.textContent = fmt(end);
  const ratio = end ? Math.min(1, Math.max(0, t / end)) : 0;
  fill.style.transform = `scaleX(${ratio})`;
  playhead.style.left = `${ratio * 100}%`;
  track.setAttribute('aria-valuenow', String(Math.round(t)));
  track.setAttribute('aria-valuemax', String(Math.round(end)));
  track.setAttribute('aria-valuetext', `${fmt(t)} of ${fmt(end)}`);
}

function render() {
  const showingListen = state.view === 'listen' && bothReady();
  setupEl.hidden = showingListen;
  listenEl.hidden = !showingListen;
  listenEl.dataset.playing = state.playing ? '1' : '0';
  document.documentElement.dataset.active = state.active;

  for (const side of ['A', 'B']) {
    const slot = slots[side];
    const info = state.slots[side];
    slot.dataset.phase = info.phase;
    slot.querySelector('[data-hint]').textContent = info.message;
    slot.querySelector('[data-sub]').textContent = info.detail;
    const plate = plates[side];
    plate.classList.toggle('active', state.active === side);
    plate.querySelector('[data-name]').textContent = info.fileName ? prettyName(info.fileName) : '';
    plate.disabled = !state.buffers[side];
  }

  letter.textContent = state.active;
  const note = showingListen ? subtitleText() : '';
  subtitle.textContent = note;
  subtitle.classList.toggle('warn', lengthMismatch());
  playBtn.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
  listenBtn.hidden = !(state.view === 'setup' && bothReady());

  const name = state.slots[state.active].fileName
    ? prettyName(state.slots[state.active].fileName)
    : `Mix ${state.active}`;
  document.title = showingListen ? `${state.active} · ${name}` : 'AB';
  stage.setAttribute('aria-label', state.playing
    ? `Hearing mix ${state.active}, ${name}. Switch mix`
    : `Play mix ${state.active}, ${name}`);

  const msg = !showingListen
    ? ''
    : state.playing
      ? `Hearing mix ${state.active}, ${name}`
      : `Paused on mix ${state.active}, ${name}`;
  if (msg !== state.lastMsg) {
    live.textContent = msg;
    state.lastMsg = msg;
  }

  renderTime();
  updateSession(name);
}

function bindSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.setActionHandler('play', () => {
      ensureContext();
      if (!bothReady() || state.playing) return;
      state.view = 'listen';
      state.stayOnSetup = false;
      begin(atEnd() ? 0 : state.offset);
    });
    navigator.mediaSession.setActionHandler('pause', () => pause());
  } catch { /* some handlers are unsupported */ }
}

function updateSession(name) {
  if (!('mediaSession' in navigator) || !bothReady()) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: name,
      artist: `Mix ${state.active}`,
    });
    navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
  } catch { /* metadata can fail before a gesture */ }
}

async function loadSide(side, file) {
  const token = ++state.tokens[side];
  if (state.playing) {
    state.offset = clampTime(position());
    state.playing = false;
    hardStop();
    stopTick();
  }
  state.buffers[side] = null;
  state.slots[side] = {
    phase: 'reading',
    fileName: file.name,
    message: 'Reading…',
    detail: prettyName(file.name),
  };
  render();

  try {
    await nextFrame();
    if (!state.ctx) throw new Error('Audio is not available in this browser.');
    const bytes = await file.arrayBuffer();
    if (token !== state.tokens[side]) return;
    const audio = await state.ctx.decodeAudioData(bytes);
    if (token !== state.tokens[side]) return;
    state.buffers[side] = audio;
    state.slots[side] = {
      phase: 'ready',
      fileName: file.name,
      message: prettyName(file.name),
      detail: file.size > LARGE_FILE ? 'Large file. An mp3 is safer on a phone.' : 'Replace',
    };
    if (state.offset > duration()) state.offset = 0;
    if (bothReady() && state.view !== 'listen' && !state.stayOnSetup) state.view = 'listen';
  } catch {
    if (token !== state.tokens[side]) return;
    state.buffers[side] = null;
    state.slots[side] = {
      phase: 'error',
      fileName: file.name,
      message: 'Couldn’t read this file',
      detail: 'Try wav, mp3, or m4a',
    };
  }
  render();
}

function onFile(side, file) {
  if (!file) return;
  if (!isAudio(file)) {
    if (!state.buffers[side]) {
      state.slots[side] = {
        phase: 'error',
        fileName: file.name,
        message: 'Not an audio file',
        detail: 'Try wav, mp3, or m4a',
      };
      render();
    }
    return;
  }
  ensureContext();
  loadSide(side, file);
}

function onFileList(fileList) {
  const files = [...fileList];
  const audio = files.filter(isAudio);
  if (!audio.length) {
    if (files[0]) onFile('A', files[0]);
    return;
  }
  if (audio.length >= 2) {
    onFile('A', audio[0]);
    onFile('B', audio[1]);
    return;
  }
  const side = !state.buffers.A ? 'A' : !state.buffers.B ? 'B' : state.active;
  onFile(side, audio[0]);
}

function bindSlot(side) {
  const slot = slots[side];
  const input = slot.querySelector('input');
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (file) onFile(side, file);
  });
  slot.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      input.click();
    }
  });
  bindDrop(slot, (fileList) => {
    const files = [...fileList];
    const audio = files.filter(isAudio);
    if (audio.length >= 2) {
      onFile('A', audio[0]);
      onFile('B', audio[1]);
      return;
    }
    if (audio[0]) onFile(side, audio[0]);
    else if (files[0]) onFile(side, files[0]);
  });
}

function bindDrop(el, onFiles) {
  let depth = 0;
  el.addEventListener('dragenter', (event) => {
    event.preventDefault();
    depth += 1;
    el.classList.add('over');
  });
  el.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  el.addEventListener('dragleave', () => {
    depth -= 1;
    if (depth <= 0) {
      depth = 0;
      el.classList.remove('over');
    }
  });
  el.addEventListener('drop', (event) => {
    event.preventDefault();
    event.stopPropagation();
    depth = 0;
    el.classList.remove('over');
    onFiles(event.dataTransfer.files);
  });
}

function timeFromClientX(clientX) {
  const rect = track.getBoundingClientRect();
  const ratio = rect.width ? (clientX - rect.left) / rect.width : 0;
  return clampTime(ratio * duration());
}

function seekTo(t, keepPlaying) {
  state.offset = clampTime(t);
  if (keepPlaying) begin(state.offset);
  else render();
}

function onSpace() {
  if (!bothReady()) return;
  ensureContext();
  if (state.view !== 'listen') {
    state.view = 'listen';
    state.stayOnSetup = false;
    begin(atEnd() ? 0 : state.offset);
    return;
  }
  if (!state.playing) {
    begin(atEnd() ? 0 : state.offset);
    return;
  }
  switchTo(state.active === 'A' ? 'B' : 'A');
}

function onKey(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.code === 'Space') {
    event.preventDefault();
    if (!event.repeat) onSpace();
    return;
  }
  if (!bothReady()) return;
  const key = event.key.toLowerCase();
  if (key === 'a' || key === 'b') {
    event.preventDefault();
    switchTo(key.toUpperCase());
    return;
  }
  if (event.code === 'Home') {
    event.preventDefault();
    ensureContext();
    seekTo(0, state.playing);
    return;
  }
  if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
    event.preventDefault();
    if (event.repeat) return;
    const step = event.shiftKey ? 30 : 5;
    const dir = event.code === 'ArrowLeft' ? -1 : 1;
    const base = state.scrubbing ? state.scrubTo : (state.playing ? position() : state.offset);
    ensureContext();
    seekTo(base + dir * step, state.playing);
  }
}

stage.addEventListener('click', () => {
  ensureContext();
  if (!state.playing) begin(atEnd() ? 0 : state.offset);
  else switchTo(state.active === 'A' ? 'B' : 'A');
});

stage.addEventListener('contextmenu', (event) => event.preventDefault());

playBtn.addEventListener('click', () => {
  ensureContext();
  if (state.playing) pause();
  else begin(atEnd() ? 0 : state.offset);
});

changeBtn.addEventListener('click', () => {
  if (state.playing) {
    state.offset = clampTime(position());
    state.playing = false;
    hardStop();
    stopTick();
  }
  state.view = 'setup';
  state.stayOnSetup = true;
  render();
});

listenBtn.addEventListener('click', () => {
  ensureContext();
  state.view = 'listen';
  state.stayOnSetup = false;
  begin(atEnd() ? 0 : state.offset);
});

for (const side of ['A', 'B']) {
  plates[side].addEventListener('click', () => {
    ensureContext();
    switchTo(side);
  });
  bindDrop(plates[side], (fileList) => {
    const files = [...fileList].filter(isAudio);
    if (files[0]) onFile(side, files[0]);
  });
  bindSlot(side);
}

track.addEventListener('pointerdown', (event) => {
  if (!bothReady()) return;
  state.scrubbing = true;
  track.classList.add('scrubbing');
  state.wasPlaying = state.playing;
  state.scrubTo = timeFromClientX(event.clientX);
  track.setPointerCapture(event.pointerId);
  renderTime();
});

track.addEventListener('pointermove', (event) => {
  if (!state.scrubbing) return;
  state.scrubTo = timeFromClientX(event.clientX);
  renderTime();
});

function endScrub(event) {
  if (!state.scrubbing) return;
  state.scrubbing = false;
  track.classList.remove('scrubbing');
  const t = timeFromClientX(event.clientX);
  seekTo(t, state.wasPlaying);
}

track.addEventListener('pointerup', endScrub);
track.addEventListener('pointercancel', endScrub);

window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => {
  if (event.defaultPrevented) return;
  event.preventDefault();
  if (event.dataTransfer) onFileList(event.dataTransfer.files);
});

document.addEventListener('keydown', onKey, true);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.ctx && state.ctx.state === 'suspended') {
    state.ctx.resume();
  }
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

render();
