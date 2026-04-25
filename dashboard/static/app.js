/**
 * Piper Dashboard — Frontend Application
 * Handles voice loading, filtering, synthesis, progress polling,
 * audio file management (play/delete), and settings.
 */

// ─── API helpers ──────────────────────────────────────────────────
const API = {
  async get(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },
  async post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },
  async del(url) {
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },
};

// ─── State ────────────────────────────────────────────────────────
let allVoices = [];
let selectedVoice = null;
let currentTaskId = null;
let pollTimer = null;
let currentPreviewAudio = null;
let currentPreviewBtn = null;

// ─── DOM refs ─────────────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
const voiceListEl = $('#voice-list');
const voiceCountEl = $('#voice-count');
const voiceSearchEl = $('#voice-search');
const filterLangEl = $('#filter-language');
const filterQualityEl = $('#filter-quality');
const selectedCardEl = $('#selected-voice-card');
const speakerSelectWrap = $('#speaker-select-wrap');
const speakerSelect = $('#speaker-select');
const scriptInput = $('#script-input');
const charCountEl = $('#char-count');
const btnClearText = $('#btn-clear-text');
const advToggle = $('#advanced-toggle');
const advIcon = $('#adv-icon');
const advSettings = $('#advanced-settings');
const btnGenerate = $('#btn-generate');
const genLabel = $('#gen-label');
const progressSection = $('#progress-section');
const progressMessage = $('#progress-message');
const progressPercent = $('#progress-percent');
const progressFill = $('#progress-fill');
const fileListEl = $('#file-list');
const filesEmpty = $('#files-empty');
const btnRefreshFiles = $('#btn-refresh-files');
const btnSettings = $('#btn-settings');
const settingsOverlay = $('#settings-overlay');
const saveDirInput = $('#save-dir-input');
const btnSettingsCancel = $('#btn-settings-cancel');
const btnSettingsSave = $('#btn-settings-save');
const toastContainer = $('#toast-container');

// ─── Toast ────────────────────────────────────────────────────────
function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

// ─── Voice Loading ────────────────────────────────────────────────
async function loadVoices() {
  try {
    const data = await API.get('/api/voices');
    allVoices = data.voices;
    renderVoiceList(allVoices);
    loadLanguages();
    showToast(`Loaded ${allVoices.length} voices`, 'success');
  } catch (e) {
    showToast('Failed to load voices: ' + e.message, 'error');
  }
}

async function loadLanguages() {
  try {
    const data = await API.get('/api/languages');
    filterLangEl.innerHTML = '<option value="">All Languages</option>';
    data.languages.forEach((l) => {
      const opt = document.createElement('option');
      opt.value = l.name_english;
      opt.textContent = `${l.name_english} (${l.name_native})`;
      filterLangEl.appendChild(opt);
    });
  } catch (e) {
    console.error('Failed to load languages', e);
  }
}

// ─── Voice Rendering ──────────────────────────────────────────────
function renderVoiceList(voices) {
  if (voices.length === 0) {
    voiceListEl.innerHTML = `
      <li class="empty-state">
        <div class="empty-state__icon">—</div>
        <div class="empty-state__text">No voices match your filters.</div>
      </li>`;
    voiceCountEl.textContent = '0';
    return;
  }

  voiceCountEl.textContent = voices.length;
  voiceListEl.innerHTML = '';

  voices.forEach((v) => {
    const li = document.createElement('li');
    li.className = 'voice-item' + (selectedVoice && selectedVoice.key === v.key ? ' active' : '');
    li.dataset.key = v.key;

    const qualityCls = `tag-${v.quality}`;
    li.innerHTML = `
      <div class="voice-item__header">
        <div class="voice-item__name">${v.name}</div>
        <button class="btn btn-secondary btn-icon voice-preview-btn" title="Preview Voice" data-preview="${v.key}">▶</button>
      </div>
      <div class="voice-item__meta">
        <span>${v.language_english}</span>
        <span>·</span>
        <span>${v.country}</span>
        <span class="voice-item__tag ${qualityCls}">${v.quality}</span>
        ${v.num_speakers > 1 ? `<span class="voice-item__tag tag-medium">${v.num_speakers} speakers</span>` : ''}
      </div>`;

    const previewBtn = li.querySelector('[data-preview]');
    previewBtn.addEventListener('click', (e) => {
      e.stopPropagation(); // Don't select the voice just by clicking preview
      playPreview(v.key, previewBtn);
    });

    li.addEventListener('click', () => selectVoice(v));
    voiceListEl.appendChild(li);
  });
}

function filterVoices() {
  const search = voiceSearchEl.value.toLowerCase();
  const lang = filterLangEl.value.toLowerCase();
  const quality = filterQualityEl.value.toLowerCase();

  const filtered = allVoices.filter((v) => {
    const matchSearch =
      !search ||
      v.name.toLowerCase().includes(search) ||
      v.key.toLowerCase().includes(search) ||
      v.language_english.toLowerCase().includes(search) ||
      v.language_native.toLowerCase().includes(search) ||
      v.country.toLowerCase().includes(search);

    const matchLang = !lang || v.language_english.toLowerCase() === lang;
    const matchQuality = !quality || v.quality.toLowerCase() === quality;

    return matchSearch && matchLang && matchQuality;
  });

  renderVoiceList(filtered);
}

// ─── Voice Selection ──────────────────────────────────────────────
function selectVoice(voice) {
  selectedVoice = voice;

  // Update card
  const initials = voice.name.substring(0, 2).toUpperCase();
  selectedCardEl.className = 'selected-voice-card';
  selectedCardEl.innerHTML = `
    <div class="selected-voice-avatar">${initials}</div>
    <div class="selected-voice-info">
      <h3>${voice.name}</h3>
      <p>${voice.language_english} · ${voice.country} · ${voice.quality}</p>
    </div>`;

  // Speaker selector
  const speakers = voice.speaker_id_map || {};
  const speakerKeys = Object.keys(speakers);
  if (speakerKeys.length > 1) {
    speakerSelect.innerHTML = '<option value="">Default Speaker</option>';
    speakerKeys.forEach((name) => {
      const opt = document.createElement('option');
      opt.value = speakers[name];
      opt.textContent = name;
      speakerSelect.appendChild(opt);
    });
    speakerSelectWrap.style.display = 'block';
  } else {
    speakerSelectWrap.style.display = 'none';
  }

  // Enable generate button
  updateGenerateButton();

  // Highlight in list
  document.querySelectorAll('.voice-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.key === voice.key);
  });
}

function updateGenerateButton() {
  btnGenerate.disabled = !selectedVoice || !scriptInput.value.trim();
}

// ─── Voice Preview ────────────────────────────────────────────────
function playPreview(voiceKey, btnEl) {
  // If clicking the same button while playing, stop it
  if (currentPreviewAudio && !currentPreviewAudio.paused && currentPreviewBtn === btnEl) {
    currentPreviewAudio.pause();
    currentPreviewAudio.currentTime = 0;
    btnEl.textContent = '▶';
    return;
  }

  // Stop any currently playing preview
  if (currentPreviewAudio) {
    currentPreviewAudio.pause();
    if (currentPreviewBtn) currentPreviewBtn.textContent = '▶';
  }

  currentPreviewBtn = btnEl;
  btnEl.textContent = '⌛'; // Loading state
  
  currentPreviewAudio = new Audio(`/api/preview/${encodeURIComponent(voiceKey)}`);
  
  currentPreviewAudio.play().then(() => {
    btnEl.textContent = '■'; // Playing state
  }).catch(e => {
    btnEl.textContent = '▶';
    showToast('Failed to load preview', 'error');
  });

  currentPreviewAudio.onended = () => {
    btnEl.textContent = '▶';
  };
}

// ─── Synthesis ────────────────────────────────────────────────────
async function startSynthesis() {
  if (!selectedVoice || !scriptInput.value.trim()) return;

  const body = {
    voice_key: selectedVoice.key,
    text: scriptInput.value,
  };

  const speakerVal = speakerSelect.value;
  if (speakerVal) body.speaker_id = parseInt(speakerVal, 10);

  // Advanced settings
  const ls = $('#set-length-scale').value;
  const ns = $('#set-noise-scale').value;
  const nw = $('#set-noise-w').value;
  const ss = $('#set-sentence-silence').value;
  if (ls) body.length_scale = parseFloat(ls);
  if (ns) body.noise_scale = parseFloat(ns);
  if (nw) body.noise_w = parseFloat(nw);
  if (ss) body.sentence_silence = parseFloat(ss);

  // Disable button, show progress
  btnGenerate.disabled = true;
  genLabel.textContent = 'Generating...';
  progressSection.classList.add('active');
  progressFill.style.width = '0%';
  progressPercent.textContent = '0%';
  progressMessage.textContent = 'Starting...';

  try {
    const res = await API.post('/api/synthesize', body);
    currentTaskId = res.task_id;
    pollProgress();
  } catch (e) {
    showToast('Synthesis failed: ' + e.message, 'error');
    resetGenerateUI();
  }
}

function pollProgress() {
  if (!currentTaskId) return;

  pollTimer = setInterval(async () => {
    try {
      const task = await API.get(`/api/task/${currentTaskId}`);
      progressMessage.textContent = task.message;
      progressPercent.textContent = task.progress + '%';
      progressFill.style.width = task.progress + '%';

      if (task.status === 'done') {
        clearInterval(pollTimer);
        pollTimer = null;
        showToast('Audio generated successfully!', 'success');
        resetGenerateUI();
        loadFiles();
      } else if (task.status === 'error') {
        clearInterval(pollTimer);
        pollTimer = null;
        showToast('Error: ' + task.message, 'error');
        resetGenerateUI();
      }
    } catch (e) {
      clearInterval(pollTimer);
      pollTimer = null;
      showToast('Polling error: ' + e.message, 'error');
      resetGenerateUI();
    }
  }, 800);
}

function resetGenerateUI() {
  btnGenerate.disabled = false;
  genLabel.textContent = '▶ Generate Speech';
  setTimeout(() => {
    progressSection.classList.remove('active');
  }, 2000);
}

// ─── File Library ─────────────────────────────────────────────────
async function loadFiles() {
  try {
    const data = await API.get('/api/files');
    renderFiles(data.files);
  } catch (e) {
    showToast('Failed to load files: ' + e.message, 'error');
  }
}

function renderFiles(files) {
  if (files.length === 0) {
    fileListEl.innerHTML = `
      <li class="empty-state" id="files-empty">
        <div class="empty-state__icon">—</div>
        <div class="empty-state__text">No files yet. Generate speech to see your audio here.</div>
      </li>`;
    return;
  }

  fileListEl.innerHTML = '';
  files.forEach((f) => {
    const size = formatBytes(f.size_bytes);
    const li = document.createElement('li');
    li.className = 'file-item';
    li.innerHTML = `
      <div class="file-item__icon">›</div>
      <div class="file-item__info">
        <div class="file-item__name" title="${f.name}">${f.name}</div>
        <div class="file-item__size">${size}</div>
      </div>
      <div class="file-item__actions">
        <button class="btn btn-secondary btn-icon" title="Play" data-play="${f.name}">▶</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${f.name}">✕</button>
      </div>`;

    // Play handler
    li.querySelector('[data-play]').addEventListener('click', (e) => {
      e.stopPropagation();
      playFile(f.name, li);
    });

    // Delete handler
    li.querySelector('[data-del]').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteFile(f.name);
    });

    fileListEl.appendChild(li);
  });
}

function playFile(name, parentLi) {
  // Remove any existing player in the list
  document.querySelectorAll('.audio-player').forEach((el) => el.remove());

  const wrapper = document.createElement('div');
  wrapper.className = 'audio-player';
  const audio = document.createElement('audio');
  audio.controls = true;
  audio.autoplay = true;
  audio.src = `/api/files/${encodeURIComponent(name)}`;
  wrapper.appendChild(audio);
  parentLi.appendChild(wrapper);
}

async function deleteFile(name) {
  try {
    await API.del(`/api/files/${encodeURIComponent(name)}`);
    showToast(`Deleted ${name}`, 'success');
    loadFiles();
  } catch (e) {
    showToast('Delete failed: ' + e.message, 'error');
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// ─── Settings ─────────────────────────────────────────────────────
async function loadSettings() {
  try {
    const data = await API.get('/api/settings');
    saveDirInput.value = data.save_directory;
  } catch (e) {
    console.error('Failed to load settings', e);
  }
}

async function saveSettings() {
  const dir = saveDirInput.value.trim();
  if (!dir) return showToast('Save path cannot be empty', 'error');

  try {
    const data = await API.post('/api/settings/save-dir', { path: dir });
    showToast('Save location updated: ' + data.save_directory, 'success');
    settingsOverlay.classList.remove('open');
    loadFiles();
  } catch (e) {
    showToast('Failed to set save dir: ' + e.message, 'error');
  }
}

// ─── Event Listeners ──────────────────────────────────────────────
voiceSearchEl.addEventListener('input', filterVoices);
filterLangEl.addEventListener('change', filterVoices);
filterQualityEl.addEventListener('change', filterVoices);

scriptInput.addEventListener('input', () => {
  const len = scriptInput.value.length;
  charCountEl.textContent = len.toLocaleString() + ' character' + (len !== 1 ? 's' : '');
  updateGenerateButton();
});

btnClearText.addEventListener('click', () => {
  scriptInput.value = '';
  charCountEl.textContent = '0 characters';
  updateGenerateButton();
});

advToggle.addEventListener('click', () => {
  const open = advSettings.classList.toggle('open');
  advIcon.classList.toggle('open', open);
});

btnGenerate.addEventListener('click', startSynthesis);

btnRefreshFiles.addEventListener('click', loadFiles);

btnSettings.addEventListener('click', () => {
  settingsOverlay.classList.add('open');
  loadSettings();
});

btnSettingsCancel.addEventListener('click', () => {
  settingsOverlay.classList.remove('open');
});

settingsOverlay.addEventListener('click', (e) => {
  if (e.target === settingsOverlay) settingsOverlay.classList.remove('open');
});

btnSettingsSave.addEventListener('click', saveSettings);

// ─── Init ─────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  loadVoices();
  loadFiles();
  loadSettings();
});
