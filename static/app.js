/* Split Shorts Studio — фронтенд (Vanilla JS) */
'use strict';

const $ = (id) => document.getElementById(id);

// Должно совпадать с POSITION_FRACTIONS в server.py ("center" = стык видео)
const POSITION_FRAC = { top: 0.18, bottom: 0.82 };
// Размер шрифта в ASS ≈ (ascent+descent), CSS font-size = em → небольшая поправка для превью
const ASS_FONT_FACTOR = 0.9;
const STORAGE_KEY = 'splitShorts.settings.v1';
const PUNCT_END = /[.!?…]$/;

const state = {
  top: { file: null, url: null, fileId: null, info: null, uploading: false, error: null },
  bottom: { file: null, url: null, fileId: null, info: null, uploading: false, error: null },
  resolution: '1080x1920',
  split: 0.5,
  trimStart: 0,
  trimEnd: 0,
  words: [],
  chunks: [],
  model: 'small',
  language: '',
  subsEnabled: true,
  style: {
    font: 'Arial',
    size: 80,
    color: '#FFFFFF',
    active_color: '#FFD400',
    outline_color: '#000000',
    outline_width: 5,
    position: 'center',
    max_words: 3,
    uppercase: true,
    bold: true,
    pop: true,
  },
  transcribing: false,
  rendering: false,
};

const vTop = $('vTop');
const vBot = $('vBot');
const overlay = $('subOverlay');

let previewScale = 0.25;
let lastSubKey = null;
let activeWordIdx = -1;
let renderedSignature = '';
let seekDragging = false;

/* ------------------------------------------------------------------ */
/*  Утилиты                                                            */
/* ------------------------------------------------------------------ */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function fmtTime(t, digits = 1) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  const sStr = s.toFixed(digits).padStart(digits ? 3 + digits : 2, '0');
  return `${String(m).padStart(2, '0')}:${sStr}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, type = 'info') {
  const colors = {
    info: 'border-white/10 bg-[#171b25] text-zinc-200',
    error: 'border-red-500/30 bg-red-950/80 text-red-200',
    ok: 'border-emerald-500/30 bg-emerald-950/80 text-emerald-200',
  };
  const el = document.createElement('div');
  el.className = `pointer-events-auto max-w-sm text-sm rounded-lg border px-3 py-2 shadow-xl transition-opacity duration-300 ${colors[type] || colors.info}`;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; }, 4200);
  setTimeout(() => el.remove(), 4600);
}

function errText(detail, status) {
  if (!detail) return `HTTP ${status}`;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) return detail.map((d) => d.msg || JSON.stringify(d)).join('; ');
  return JSON.stringify(detail);
}

async function apiJson(url, body) {
  const opts = body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(url, opts);
  let data = {};
  try { data = await r.json(); } catch (_) { /* пустой ответ */ }
  if (!r.ok) throw new Error(errText(data.detail, r.status));
  return data;
}

function uploadFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let d = {};
      try { d = JSON.parse(xhr.responseText); } catch (_) { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(d);
      else reject(new Error(errText(d.detail, xhr.status)));
    };
    xhr.onerror = () => reject(new Error('Сервер недоступен'));
    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

/* ------------------------------------------------------------------ */
/*  Настройки (localStorage)                                           */
/* ------------------------------------------------------------------ */
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!s) return;
    if (s.resolution) state.resolution = s.resolution;
    if (typeof s.split === 'number') state.split = clamp(s.split, 0.2, 0.8);
    if (s.model) state.model = s.model;
    if (typeof s.language === 'string') state.language = s.language;
    if (typeof s.subsEnabled === 'boolean') state.subsEnabled = s.subsEnabled;
    if (s.style) Object.assign(state.style, s.style);
  } catch (_) { /* ignore */ }
}

function saveSettings() {
  const { resolution, split, model, language, subsEnabled, style } = state;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ resolution, split, model, language, subsEnabled, style }));
}

/* ------------------------------------------------------------------ */
/*  Системный статус и шрифты                                          */
/* ------------------------------------------------------------------ */
async function loadStatus() {
  const box = $('sysBadges');
  const badge = (ok, label, title) =>
    `<span class="badge ${ok ? 'border-emerald-500/30 text-emerald-300 bg-emerald-500/10' : 'border-zinc-600/40 text-zinc-500 bg-white/[0.02]'}" title="${escapeHtml(title || '')}">
       <span class="w-1.5 h-1.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-zinc-600'}"></span>${label}</span>`;
  box.innerHTML = '<span class="text-zinc-500">проверка системы…</span>';
  try {
    const s = await apiJson('/api/status');
    box.innerHTML = [
      badge(s.ffmpeg, 'FFmpeg', s.ffmpeg_version || 'FFmpeg не найден'),
      badge(s.nvenc, s.nvenc ? 'NVENC' : 'NVENC → x264', s.nvenc ? 'Аппаратное кодирование NVIDIA' : 'Будет использован libx264'),
      badge(s.whisper, 'Whisper', s.whisper ? 'faster-whisper установлен' : 'pip install faster-whisper'),
      badge(s.cuda, s.cuda ? 'CUDA' : 'CPU', s.cuda ? 'Распознавание на GPU (float16)' : 'Распознавание на CPU (int8)'),
    ].join('');
    if (!s.ffmpeg) toast('FFmpeg не найден в системе — установите его и добавьте в PATH', 'error');
    if (!s.whisper) toast('faster-whisper не установлен — субтитры недоступны', 'error');
  } catch (e) {
    box.innerHTML = badge(false, 'сервер недоступен', e.message);
  }
}

async function loadFonts() {
  const sel = $('font');
  let data = { system: ['Arial'], custom: [] };
  try { data = await apiJson('/api/fonts'); } catch (_) { /* fallback */ }

  const css = data.custom
    .map((f) => `@font-face{font-family:"${f.family.replace(/"/g, '')}";src:url("${f.url}");font-display:swap;}`)
    .join('\n');
  if (css) {
    const st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);
  }

  const opt = (name) => `<option value="${escapeHtml(name)}" style="font-family:'${escapeHtml(name)}'">${escapeHtml(name)}</option>`;
  let html = '';
  if (data.custom.length) html += `<optgroup label="Папка fonts/">${data.custom.map((f) => opt(f.family)).join('')}</optgroup>`;
  html += `<optgroup label="Системные">${data.system.map(opt).join('')}</optgroup>`;
  sel.innerHTML = html;

  const all = [...data.custom.map((f) => f.family), ...data.system];
  if (!all.includes(state.style.font)) state.style.font = all[0] || 'Arial';
  sel.value = state.style.font;
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { lastSubKey = null; });
  applySubtitleStyle();
}

/* ------------------------------------------------------------------ */
/*  Загрузка файлов                                                    */
/* ------------------------------------------------------------------ */
function isVideoFile(file) {
  return /^video\//.test(file.type) || /\.(mp4|mov|mkv|webm|avi|m4v|mpg|mpeg|ts)$/i.test(file.name);
}

function updateDropUI(kind, progress) {
  const s = state[kind];
  const nameEl = $(kind + 'Name');
  const metaEl = $(kind + 'Meta');
  const bar = $(kind + 'Prog');
  if (!s.file) return;
  nameEl.textContent = s.file.name;
  nameEl.classList.replace('text-zinc-500', 'text-zinc-300');

  if (s.uploading) {
    const p = Math.round((progress || 0) * 100);
    bar.style.width = p + '%';
    bar.classList.remove('bg-red-500');
    metaEl.textContent = p < 100 ? `Загрузка на сервер… ${p}%` : 'Анализ файла…';
  } else if (s.error) {
    bar.style.width = '100%';
    bar.classList.add('bg-red-500');
    metaEl.innerHTML = `<span class="text-red-400">Ошибка: ${escapeHtml(s.error)}</span>`;
  } else if (s.info) {
    bar.style.width = '100%';
    const i = s.info;
    const audio = kind === 'top' ? (i.has_audio ? ' · 🔊 есть звук' : ' · ⚠ нет звука') : '';
    metaEl.textContent = `${fmtTime(i.duration)} · ${i.width}×${i.height} · ${Math.round(i.fps)} fps${audio}`;
  }
}

async function handleFile(kind, file) {
  if (!file) return;
  if (!isVideoFile(file)) { toast('Нужен видеофайл', 'error'); return; }

  const s = state[kind];
  if (s.url) URL.revokeObjectURL(s.url);
  pauseAll();

  s.file = file;
  s.url = URL.createObjectURL(file);
  s.fileId = null;
  s.info = null;
  s.error = null;
  s.uploading = true;

  const v = kind === 'top' ? vTop : vBot;
  v.src = s.url;
  v.load();
  $(kind + 'Placeholder').classList.add('hidden');

  if (kind === 'top') {
    state.words = [];
    state.trimStart = 0;
    state.trimEnd = 0;
    rebuildChunks();
    renderWordList();
    $('transcribeStatus').textContent = '';
  }
  updateDropUI(kind, 0);
  updateButtons();

  const token = s.url;
  try {
    const info = await uploadFile(file, (p) => { if (s.url === token) updateDropUI(kind, p); });
    if (s.url !== token) return;
    s.fileId = info.file_id;
    s.info = info;
    if (kind === 'top' && !(state.trimEnd > 0) && info.duration > 0) {
      state.trimEnd = info.duration;
      updateTrimUI();
    }
    if (kind === 'top' && !info.has_audio) toast('В верхнем видео нет звука — распознавание невозможно', 'error');
  } catch (e) {
    if (s.url !== token) return;
    s.error = e.message;
    toast(`Загрузка «${file.name}»: ${e.message}`, 'error');
  } finally {
    if (s.url === token) {
      s.uploading = false;
      updateDropUI(kind);
      updateButtons();
    }
  }
}

function setupDropzone(kind, zoneId, inputId) {
  const zone = $(zoneId);
  const input = $(inputId);
  input.addEventListener('change', () => { handleFile(kind, input.files[0]); input.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => {
    e.preventDefault();
    zone.classList.add('drag');
  }));
  ['dragleave', 'dragend'].forEach((ev) => zone.addEventListener(ev, () => zone.classList.remove('drag')));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    handleFile(kind, file);
  });
}

/* ------------------------------------------------------------------ */
/*  Превью: раскладка                                                  */
/* ------------------------------------------------------------------ */
function getRes() {
  const [w, h] = state.resolution.split('x').map(Number);
  return { w, h };
}

function layoutPreview() {
  const { w, h } = getRes();
  const stage = $('stage');
  const canvas = $('canvas');
  const pad = 40;
  const aw = Math.max(50, stage.clientWidth - pad);
  const ah = Math.max(50, stage.clientHeight - pad);
  let ch = ah;
  let cw = (ch * w) / h;
  if (cw > aw) { cw = aw; ch = (cw * h) / w; }
  canvas.style.width = `${Math.round(cw)}px`;
  canvas.style.height = `${Math.round(ch)}px`;

  const topH = Math.round(ch * state.split);
  $('paneTop').style.height = `${topH}px`;
  $('paneBot').style.height = `${Math.round(ch) - topH}px`;
  $('seam').style.top = `${topH}px`;
  $('resLabel').textContent = `${w}×${h}`;

  previewScale = ch / h;
  applySubtitleStyle();
}

/* ------------------------------------------------------------------ */
/*  Субтитры: разбиение на фразы и отображение                         */
/* ------------------------------------------------------------------ */
// Алгоритм идентичен build_chunks() в server.py
function rebuildChunks() {
  const max = Math.max(1, state.style.max_words | 0);
  const chunks = [];
  let cur = [];
  state.words.forEach((w, idx) => {
    const text = (w.word || '').trim();
    if (!text) return;
    if (cur.length) {
      const prev = cur[cur.length - 1];
      if (cur.length >= max || w.start - prev.end > 0.6 || PUNCT_END.test(prev.text)) {
        chunks.push(cur);
        cur = [];
      }
    }
    cur.push({ idx, text, start: w.start, end: w.end });
  });
  if (cur.length) chunks.push(cur);
  for (const c of chunks) {
    c.forEach((x, i) => {
      x.evStart = x.start;
      x.evEnd = i + 1 < c.length ? c[i + 1].start : x.end;
      if (x.evEnd < x.evStart + 0.05) x.evEnd = x.evStart + 0.05;
    });
  }
  state.chunks = chunks;
  lastSubKey = null;
}

function chunkSignature() {
  return state.chunks.map((c) => c.map((x) => x.idx).join(',')).join('|');
}

function findActive(t) {
  const chunks = state.chunks;
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = chunks[mid];
    if (t < c[0].evStart) hi = mid - 1;
    else if (t >= c[c.length - 1].evEnd) lo = mid + 1;
    else {
      for (let i = 0; i < c.length; i++) {
        if (t >= c[i].evStart && t < c[i].evEnd) return { ci: mid, wi: i };
      }
      return { ci: mid, wi: c.length - 1 };
    }
  }
  return null;
}

function outlineShadow(r, color) {
  if (r <= 0.05) return 'none';
  const rings = r > 3 ? [r, r * 0.6, r * 0.3] : [r];
  const out = [];
  for (const rr of rings) {
    const steps = Math.max(12, Math.min(32, Math.round(rr * 6)));
    for (let k = 0; k < steps; k++) {
      const a = (2 * Math.PI * k) / steps;
      out.push(`${(Math.cos(a) * rr).toFixed(2)}px ${(Math.sin(a) * rr).toFixed(2)}px 0 ${color}`);
    }
  }
  return out.join(',');
}

function applySubtitleStyle() {
  const st = state.style;
  overlay.style.fontFamily = `"${st.font}", Arial, sans-serif`;
  overlay.style.fontSize = `${(st.size * previewScale * ASS_FONT_FACTOR).toFixed(2)}px`;
  overlay.style.fontWeight = st.bold ? '700' : '400';
  overlay.style.color = st.color;
  overlay.style.textTransform = st.uppercase ? 'uppercase' : 'none';
  overlay.style.textShadow = outlineShadow(st.outline_width * previewScale, st.outline_color);
  const frac = st.position === 'center' ? state.split : (POSITION_FRAC[st.position] ?? state.split);
  overlay.style.top = `${(frac * 100).toFixed(3)}%`;
  lastSubKey = null;
}

function renderSubtitle(t) {
  const a = state.subsEnabled ? findActive(t) : null;
  const key = a ? `${a.ci}:${a.wi}` : 'none';
  if (key !== lastSubKey) {
    lastSubKey = key;
    if (!a) {
      overlay.innerHTML = '';
    } else {
      const st = state.style;
      const c = state.chunks[a.ci];
      overlay.innerHTML = c.map((x, i) => {
        if (i !== a.wi) return `<span>${escapeHtml(x.text)}</span>`;
        const pop = st.pop ? 'transform:scale(1.15);' : '';
        return `<span style="color:${st.active_color};${pop}">${escapeHtml(x.text)}</span>`;
      }).join(' ');
    }
  }
  const idx = a ? state.chunks[a.ci][a.wi].idx : -1;
  if (idx !== activeWordIdx) highlightListWord(idx);
}

/* ------------------------------------------------------------------ */
/*  Редактор слов                                                      */
/* ------------------------------------------------------------------ */
function renderWordList() {
  const list = $('wordList');
  activeWordIdx = -1;
  renderedSignature = chunkSignature();
  const total = state.words.filter((w) => (w.word || '').trim()).length;
  $('wordCount').textContent = total ? `${total} слов · ${state.chunks.length} фраз` : '';

  if (!state.chunks.length) {
    list.innerHTML = `
      <div class="h-full grid place-items-center text-center px-6">
        <div class="text-zinc-600 text-xs leading-relaxed">
          <div class="text-3xl mb-2 opacity-40">💬</div>
          Загрузите верхнее видео и нажмите<br><span class="text-zinc-400">«Сгенерировать субтитры»</span>
        </div>
      </div>`;
    return;
  }

  const scroll = list.scrollTop;
  list.innerHTML = state.chunks.map((c) => {
    const words = c.map((x) => {
      const size = Math.max(2, x.text.length + 1);
      return `<input class="word-input" data-idx="${x.idx}" value="${escapeHtml(x.text)}" size="${size}"
                title="${fmtTime(x.start, 2)} → ${fmtTime(x.end, 2)}" spellcheck="false" />`;
    }).join('');
    return `
      <div class="chunk-row flex gap-2 items-start">
        <button class="shrink-0 mt-0.5 text-[10px] font-mono tabular-nums text-zinc-500 hover:text-fuchsia-300 bg-white/[0.03] hover:bg-fuchsia-500/10 rounded px-1.5 py-1 transition"
                data-seek="${c[0].start}">${fmtTime(c[0].start, 2)}<br><span class="text-zinc-600">${fmtTime(c[c.length - 1].end, 2)}</span></button>
        <div class="flex flex-wrap gap-0.5 min-w-0">${words}</div>
      </div>`;
  }).join('');
  list.scrollTop = scroll;
}

function highlightListWord(idx) {
  const list = $('wordList');
  if (activeWordIdx >= 0) {
    const prev = list.querySelector(`[data-idx="${activeWordIdx}"]`);
    if (prev) prev.classList.remove('active');
  }
  activeWordIdx = idx;
  if (idx < 0) return;
  const el = list.querySelector(`[data-idx="${idx}"]`);
  if (!el) return;
  el.classList.add('active');
  const editing = document.activeElement && list.contains(document.activeElement);
  if (!vTop.paused && !editing) el.scrollIntoView({ block: 'nearest' });
}

function setupWordList() {
  const list = $('wordList');

  list.addEventListener('input', (e) => {
    const el = e.target;
    if (!el.classList.contains('word-input')) return;
    const idx = Number(el.dataset.idx);
    if (!state.words[idx]) return;
    state.words[idx].word = el.value;
    el.size = Math.max(2, el.value.length + 1);
    rebuildChunks();
  });

  list.addEventListener('change', (e) => {
    if (!e.target.classList.contains('word-input')) return;
    if (chunkSignature() !== renderedSignature) {
      const focusedIdx = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.idx : null;
      renderWordList();
      if (focusedIdx != null) {
        const el = list.querySelector(`[data-idx="${focusedIdx}"]`);
        if (el) el.focus();
      }
    }
  });

  list.addEventListener('keydown', (e) => {
    if (!e.target.classList.contains('word-input') || e.key !== 'Enter') return;
    e.preventDefault();
    const inputs = [...list.querySelectorAll('.word-input')];
    const i = inputs.indexOf(e.target);
    const next = inputs[i + 1];
    if (next) { next.focus(); next.select(); } else e.target.blur();
  });

  list.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el.classList.contains('word-input')) return;
    const w = state.words[Number(el.dataset.idx)];
    if (w && state.top.url) {
      pauseAll();
      vTop.currentTime = w.start + 0.01;
    }
  });

  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-seek]');
    if (!btn || !state.top.url) return;
    vTop.currentTime = Number(btn.dataset.seek) + 0.01;
    playAll();
  });
}

/* ------------------------------------------------------------------ */
/*  Плеер: синхронизация двух <video>                                  */
/* ------------------------------------------------------------------ */
function hasTop() { return !!state.top.url; }
function hasBottom() { return !!state.bottom.url; }
function effectiveEnd() {
  return state.trimEnd > state.trimStart ? state.trimEnd : (vTop.duration || 0);
}

function syncBottom(force) {
  if (!hasTop() || !hasBottom() || !(vBot.duration > 0)) return;
  if (vBot.seeking && !force) return;
  const d = vBot.duration;
  const rel = Math.max(0, vTop.currentTime - state.trimStart);
  const target = rel % d;
  let diff = Math.abs(vBot.currentTime - target);
  diff = Math.min(diff, d - diff);
  if (force || diff > 0.3) {
    try { vBot.currentTime = target; } catch (_) { /* not ready */ }
  }
}

function playAll() {
  if (hasTop()) {
    const end = effectiveEnd();
    if (vTop.currentTime < state.trimStart - 0.01 || (end && vTop.currentTime >= end - 0.05)) {
      vTop.currentTime = state.trimStart;
    }
    vTop.play().catch((e) => toast(`Превью: ${e.message}`, 'error'));
  } else if (hasBottom()) {
    vBot.play().catch(() => {});
  }
}

function pauseAll() {
  vTop.pause();
  vBot.pause();
}

function togglePlay() {
  const playing = hasTop() ? !vTop.paused : !vBot.paused;
  if (playing) pauseAll(); else playAll();
}

function updatePlayIcon() {
  const playing = hasTop() ? !vTop.paused : !vBot.paused;
  $('icoPlay').classList.toggle('hidden', playing);
  $('icoPause').classList.toggle('hidden', !playing);
}

function updateTransport(t) {
  const start = state.trimStart;
  const end = effectiveEnd();
  const len = Math.max(0, end - start);
  $('timeCur').textContent = fmtTime(clamp(t - start, 0, len));
  $('timeDur').textContent = fmtTime(len);
  if (!seekDragging && len > 0) $('seek').value = String(Math.round(((t - start) / len) * 1000));
}

function setupPlayer() {
  vTop.addEventListener('loadedmetadata', () => {
    if (!(state.trimEnd > 0) || state.trimEnd > vTop.duration) state.trimEnd = vTop.duration;
    state.trimStart = clamp(state.trimStart, 0, Math.max(0, vTop.duration - 0.1));
    vTop.currentTime = state.trimStart;
    updateTrimUI();
  });
  vTop.addEventListener('play', () => {
    if (hasBottom()) { syncBottom(true); vBot.play().catch(() => {}); }
    updatePlayIcon();
  });
  vTop.addEventListener('pause', () => { vBot.pause(); updatePlayIcon(); });
  vTop.addEventListener('seeked', () => syncBottom(true));
  vTop.addEventListener('ended', () => { vTop.currentTime = state.trimStart; playAll(); });
  vTop.addEventListener('error', () => {
    if (state.top.url) toast('Браузер не может воспроизвести верхнее видео (кодек). Рендер всё равно будет работать.', 'error');
  });

  vBot.addEventListener('loadedmetadata', () => syncBottom(true));
  vBot.addEventListener('play', updatePlayIcon);
  vBot.addEventListener('pause', updatePlayIcon);
  vBot.addEventListener('error', () => {
    if (state.bottom.url) toast('Браузер не может воспроизвести нижнее видео (кодек). Рендер всё равно будет работать.', 'error');
  });

  $('btnPlay').addEventListener('click', togglePlay);
  $('canvas').addEventListener('click', togglePlay);

  const seek = $('seek');
  seek.addEventListener('pointerdown', () => { seekDragging = true; });
  seek.addEventListener('pointerup', () => { seekDragging = false; });
  seek.addEventListener('input', () => {
    if (!hasTop()) return;
    const len = effectiveEnd() - state.trimStart;
    vTop.currentTime = state.trimStart + (Number(seek.value) / 1000) * len;
  });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'select', 'textarea', 'button'].includes(tag)) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (hasTop() && e.code === 'ArrowLeft') vTop.currentTime = Math.max(state.trimStart, vTop.currentTime - 2);
    if (hasTop() && e.code === 'ArrowRight') vTop.currentTime = Math.min(effectiveEnd(), vTop.currentTime + 2);
  });

  new ResizeObserver(layoutPreview).observe($('stage'));
  requestAnimationFrame(tick);
}

function tick() {
  if (hasTop()) {
    const end = effectiveEnd();
    if (!vTop.paused && end > 0 && vTop.currentTime >= end - 0.02) {
      vTop.currentTime = state.trimStart;
      syncBottom(true);
    }
    if (!vTop.paused) syncBottom(false);
    const t = vTop.currentTime;
    renderSubtitle(t);
    updateTransport(t);
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ */
/*  Обрезка                                                            */
/* ------------------------------------------------------------------ */
function topDuration() {
  return vTop.duration || (state.top.info && state.top.info.duration) || 0;
}

function updateTrimUI() {
  const dur = topDuration();
  $('trimStart').value = state.trimStart.toFixed(2);
  $('trimEnd').value = (state.trimEnd || 0).toFixed(2);
  $('trimStart').max = String(dur);
  $('trimEnd').max = String(dur);
  if (!hasTop()) { $('clipInfo').textContent = 'Загрузите верхнее видео'; return; }
  const len = Math.max(0, effectiveEnd() - state.trimStart);
  let extra = '';
  const bd = vBot.duration || (state.bottom.info && state.bottom.info.duration) || 0;
  if (bd > 0) extra = bd < len ? ' · нижнее видео будет зациклено' : ' · нижнее видео будет обрезано';
  $('clipInfo').innerHTML = `Итоговая длительность: <span class="text-zinc-300">${fmtTime(len)}</span>${extra}`;
}

function applyTrim(changed) {
  const dur = topDuration();
  let s = parseFloat($('trimStart').value);
  let e = parseFloat($('trimEnd').value);
  if (!isFinite(s)) s = 0;
  if (!isFinite(e) || e <= 0) e = dur;
  s = clamp(s, 0, Math.max(0, dur - 0.1));
  e = clamp(e, 0, dur || e);
  if (e <= s + 0.1) {
    if (changed === 'start') e = Math.min(dur || s + 0.1, s + 0.1);
    else s = Math.max(0, e - 0.1);
  }
  state.trimStart = s;
  state.trimEnd = e;
  updateTrimUI();
  if (hasTop() && (vTop.currentTime < s || vTop.currentTime > e)) vTop.currentTime = s;
}

/* ------------------------------------------------------------------ */
/*  Элементы управления                                                */
/* ------------------------------------------------------------------ */
function updatePositionButtons() {
  document.querySelectorAll('#positionGroup [data-pos]').forEach((b) => {
    const on = b.dataset.pos === state.style.position;
    b.className = `rounded py-1.5 transition ${on ? 'bg-fuchsia-600 text-white' : 'text-zinc-400 hover:bg-white/5'}`;
  });
}

function syncControlsFromState() {
  const st = state.style;
  $('resolution').value = state.resolution;
  $('split').value = String(Math.round(state.split * 100));
  $('splitLabel').textContent = `${Math.round(state.split * 100)}% / ${100 - Math.round(state.split * 100)}%`;
  $('fontSize').value = String(st.size);
  $('fontSizeVal').textContent = String(st.size);
  $('colorText').value = st.color.toLowerCase();
  $('colorActive').value = st.active_color.toLowerCase();
  $('colorOutline').value = st.outline_color.toLowerCase();
  $('colorTextVal').textContent = st.color.toUpperCase();
  $('colorActiveVal').textContent = st.active_color.toUpperCase();
  $('colorOutlineVal').textContent = st.outline_color.toUpperCase();
  $('outlineWidth').value = String(st.outline_width);
  $('outlineWidthVal').textContent = String(st.outline_width);
  $('maxWords').value = String(st.max_words);
  $('maxWordsVal').textContent = String(st.max_words);
  $('optUpper').checked = st.uppercase;
  $('optBold').checked = st.bold;
  $('optPop').checked = st.pop;
  $('model').value = state.model;
  $('language').value = state.language;
  $('subsEnabled').checked = state.subsEnabled;
  updatePositionButtons();
}

function onStyleChanged() {
  syncControlsFromState();
  applySubtitleStyle();
  saveSettings();
}

function setupControls() {
  $('resolution').addEventListener('change', (e) => { state.resolution = e.target.value; saveSettings(); layoutPreview(); });

  $('split').addEventListener('input', (e) => {
    state.split = Number(e.target.value) / 100;
    syncControlsFromState();
    layoutPreview();
    saveSettings();
  });
  $('splitReset').addEventListener('click', (e) => {
    e.preventDefault();
    state.split = 0.5;
    syncControlsFromState();
    layoutPreview();
    saveSettings();
  });

  $('trimStart').addEventListener('change', () => applyTrim('start'));
  $('trimEnd').addEventListener('change', () => applyTrim('end'));
  $('setStart').addEventListener('click', () => {
    if (!hasTop()) return;
    $('trimStart').value = vTop.currentTime.toFixed(2);
    applyTrim('start');
  });
  $('setEnd').addEventListener('click', () => {
    if (!hasTop()) return;
    $('trimEnd').value = vTop.currentTime.toFixed(2);
    applyTrim('end');
  });

  $('font').addEventListener('change', (e) => { state.style.font = e.target.value; onStyleChanged(); });
  $('fontSize').addEventListener('input', (e) => { state.style.size = Number(e.target.value); onStyleChanged(); });
  $('colorText').addEventListener('input', (e) => { state.style.color = e.target.value.toUpperCase(); onStyleChanged(); });
  $('colorActive').addEventListener('input', (e) => { state.style.active_color = e.target.value.toUpperCase(); onStyleChanged(); });
  $('colorOutline').addEventListener('input', (e) => { state.style.outline_color = e.target.value.toUpperCase(); onStyleChanged(); });
  $('outlineWidth').addEventListener('input', (e) => { state.style.outline_width = Number(e.target.value); onStyleChanged(); });
  $('maxWords').addEventListener('input', (e) => {
    state.style.max_words = Number(e.target.value);
    onStyleChanged();
    rebuildChunks();
    renderWordList();
  });
  $('optUpper').addEventListener('change', (e) => { state.style.uppercase = e.target.checked; onStyleChanged(); });
  $('optBold').addEventListener('change', (e) => { state.style.bold = e.target.checked; onStyleChanged(); });
  $('optPop').addEventListener('change', (e) => { state.style.pop = e.target.checked; onStyleChanged(); });
  document.querySelectorAll('#positionGroup [data-pos]').forEach((b) => b.addEventListener('click', () => {
    state.style.position = b.dataset.pos;
    onStyleChanged();
  }));

  $('model').addEventListener('change', (e) => { state.model = e.target.value; saveSettings(); });
  $('language').addEventListener('change', (e) => { state.language = e.target.value; saveSettings(); });
  $('subsEnabled').addEventListener('change', (e) => { state.subsEnabled = e.target.checked; lastSubKey = null; saveSettings(); });

  $('btnTranscribe').addEventListener('click', transcribe);
  $('btnRender').addEventListener('click', startRender);
}

function updateButtons() {
  const topReady = !!state.top.fileId;
  const botReady = !!state.bottom.fileId;
  $('btnTranscribe').disabled = !topReady || state.transcribing || (state.top.info && !state.top.info.has_audio);
  $('btnRender').disabled = !topReady || !botReady || state.rendering;
  updateTrimUI();
}

/* ------------------------------------------------------------------ */
/*  Распознавание                                                      */
/* ------------------------------------------------------------------ */
async function transcribe() {
  if (!state.top.fileId) { toast('Дождитесь загрузки верхнего видео', 'error'); return; }
  if (state.words.length && !confirm('Текущие субтитры (и ваши правки) будут заменены. Продолжить?')) return;

  state.transcribing = true;
  updateButtons();
  $('transcribeSpinner').classList.remove('hidden');
  $('transcribeLabel').textContent = 'Распознавание…';
  const statusEl = $('transcribeStatus');
  const t0 = performance.now();
  const timer = setInterval(() => {
    const sec = Math.round((performance.now() - t0) / 1000);
    statusEl.textContent = `Идёт распознавание (${state.model})… ${sec} с. Первый запуск скачивает модель — это может занять время.`;
  }, 500);

  try {
    const d = await apiJson('/api/transcribe', {
      file_id: state.top.fileId,
      start: state.trimStart,
      end: state.trimEnd > state.trimStart ? state.trimEnd : null,
      model: state.model,
      language: state.language || null,
    });
    state.words = d.words;
    rebuildChunks();
    renderWordList();
    statusEl.innerHTML = `<span class="text-emerald-400">✓</span> ${d.words.length} слов · язык: <b>${escapeHtml(d.language || '?')}</b> · ${escapeHtml(String(d.device).toUpperCase())} · ${d.elapsed} с`;
    if (!d.words.length) toast('Речь не обнаружена', 'error');
    else toast('Субтитры готовы — проверьте и поправьте текст', 'ok');
  } catch (e) {
    statusEl.innerHTML = `<span class="text-red-400">Ошибка: ${escapeHtml(e.message)}</span>`;
    toast(e.message, 'error');
  } finally {
    clearInterval(timer);
    state.transcribing = false;
    $('transcribeSpinner').classList.add('hidden');
    $('transcribeLabel').textContent = 'Сгенерировать субтитры';
    updateButtons();
  }
}

/* ------------------------------------------------------------------ */
/*  Рендер                                                             */
/* ------------------------------------------------------------------ */
function setRenderBusy(busy) {
  state.rendering = busy;
  $('renderSpinner').classList.toggle('hidden', !busy);
  $('renderLabel').textContent = busy ? 'Рендер…' : 'Рендер видео';
  updateButtons();
}

async function startRender() {
  if (!state.top.fileId || !state.bottom.fileId) return;
  setRenderBusy(true);
  $('renderResult').classList.add('hidden');
  $('renderBar').style.width = '0%';
  $('renderStatus').textContent = 'Подготовка…';

  const words = state.words
    .filter((w) => (w.word || '').trim())
    .map((w) => ({ start: w.start, end: w.end, word: w.word.trim() }));

  try {
    const d = await apiJson('/api/render', {
      top_id: state.top.fileId,
      bottom_id: state.bottom.fileId,
      resolution: state.resolution,
      split: state.split,
      trim_start: state.trimStart,
      trim_end: state.trimEnd > state.trimStart ? state.trimEnd : null,
      words,
      style: state.style,
      subtitles_enabled: state.subsEnabled,
    });
    pollJob(d.job_id, performance.now());
  } catch (e) {
    $('renderStatus').innerHTML = `<span class="text-red-400">Ошибка: ${escapeHtml(e.message)}</span>`;
    toast(e.message, 'error');
    setRenderBusy(false);
  }
}

async function pollJob(jobId, t0, failures = 0) {
  try {
    const j = await apiJson(`/api/render/${jobId}`);
    const pct = Math.round((j.progress || 0) * 100);
    $('renderBar').style.width = `${pct}%`;
    const sec = Math.round((performance.now() - t0) / 1000);

    if (j.status === 'done') {
      $('renderStatus').innerHTML = `<span class="text-emerald-400">✓ Готово</span> за ${j.elapsed} с · ${escapeHtml(j.encoder || '')} · ${escapeHtml(j.filename)}`;
      $('downloadLink').href = j.download_url;
      $('openLink').href = j.url;
      $('renderResult').classList.remove('hidden');
      toast('Видео готово!', 'ok');
      setRenderBusy(false);
      return;
    }
    if (j.status === 'error') {
      $('renderBar').style.width = '0%';
      $('renderStatus').innerHTML = `<span class="text-red-400">${escapeHtml(j.error || 'Ошибка рендера')}</span>`;
      toast('Ошибка рендера — подробности в панели экспорта', 'error');
      setRenderBusy(false);
      return;
    }
    $('renderStatus').textContent = j.status === 'queued'
      ? 'В очереди…'
      : `Кодирование (${j.encoder || '…'}) — ${pct}% · ${sec} с`;
    setTimeout(() => pollJob(jobId, t0, 0), 700);
  } catch (e) {
    if (failures > 5) {
      $('renderStatus').innerHTML = `<span class="text-red-400">Потеряна связь с сервером: ${escapeHtml(e.message)}</span>`;
      setRenderBusy(false);
      return;
    }
    setTimeout(() => pollJob(jobId, t0, failures + 1), 1500);
  }
}

/* ------------------------------------------------------------------ */
/*  Инициализация                                                      */
/* ------------------------------------------------------------------ */
function init() {
  loadSettings();
  syncControlsFromState();
  setupDropzone('top', 'dropTop', 'fileTop');
  setupDropzone('bottom', 'dropBottom', 'fileBottom');
  setupControls();
  setupWordList();
  setupPlayer();
  rebuildChunks();
  renderWordList();
  layoutPreview();
  updateButtons();
  loadFonts();
  loadStatus();

  // Блокируем открытие файла браузером при промахе мимо dropzone
  ['dragover', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => e.preventDefault()));
}

init();
