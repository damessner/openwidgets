// OpenWidgets — live worksheet player (/l/<CODE>).
// Flow: resume (live token in localStorage) or join by name (name-rejoin on
// the server) → lobby until the teacher starts → step-by-step player locked to
// the teacher's current page → SSE for step changes, audio broadcasts and
// per-response results → done screen when the teacher ends the session.
import { registerMessages, initLocale, getLocale, applyI18n, t } from './lib/i18n.js';
import { h, qs, clear, toast, formatNumber, renderRichText } from './lib/dom.js';
import { get, post, put, errorMessage } from './lib/api.js';
import { icon } from './lib/icons.js';
import { mountItem } from './render/index.js';
import { resolvePageLayout, itemHasAudio } from '../shared/activity.js';

registerMessages({
  de: {
    'live.skip': 'Zum Inhalt springen',
    'live.footer': 'OpenWidgets — Live-Arbeitsblatt',
    'live.exit': 'Beenden',
    'live.loading': 'Lädt …',
    'live.join_eyebrow': 'Live-Arbeitsblatt',
    'live.join_hint': 'Gib deinen Namen ein — wenn du schon dabei warst, wirst du automatisch wieder verbunden.',
    'live.name_label': 'Dein Name',
    'live.name_placeholder': 'z. B. Elias',
    'live.join_button': 'Beitreten',
    'live.name_required': 'Bitte gib deinen Namen ein',
    'live.lobby_title': 'Gleich geht es los!',
    'live.lobby_hint': 'Warte, bis deine Lehrkraft die erste Aufgabe startet.',
    'live.step_of': 'Aufgabe {current} von {total}',
    'live.waiting_step': 'Diese Aufgabe ist noch nicht freigeschaltet.',
    'live.done_title': 'Live-Runde beendet',
    'live.done_hint': 'Danke fürs Mitmachen! Diese Seite bleibt erreichbar — du kannst später mit deinem Namen dein Ergebnis ansehen.',
    'live.done_review': 'Dein Ergebnis (alle Seiten)',
    'live.done_url': 'Link dieser Live-Runde',
    'live.score_label': 'Dein Zwischenergebnis',
    'live.saved': 'Gespeichert',
    'live.saving': 'Speichert …',
    'live.connection_lost': 'Verbindung verloren — versuche es erneut …',
    'live.audio_started': 'Die Lehrkraft spielt gerade das Audio ab',
    'live.submitted': 'Abgegeben — warte auf die nächste Aufgabe.',
    'live.error_title': ' etwas ist schiefgelaufen',
    'live.audio_disabled': 'Audio ist von der Lehrkraft gesperrt.',
    'live.audio_limit': 'Du hast das Audio {count}× angehört — das Limit ist erreicht.',
    'live.time_up': 'Die Zeit für diese Seite ist abgelaufen.',
    'live.timer_label': 'Verbleibende Zeit',
  },
  en: {
    'live.skip': 'Skip to content',
    'live.footer': 'OpenWidgets — live worksheet',
    'live.exit': 'Exit',
    'live.loading': 'Loading …',
    'live.join_eyebrow': 'Live worksheet',
    'live.join_hint': 'Enter your name — if you already joined, you are reconnected automatically.',
    'live.name_label': 'Your name',
    'live.name_placeholder': 'e.g. Elias',
    'live.join_button': 'Join',
    'live.name_required': 'Please enter your name',
    'live.lobby_title': 'Starting soon!',
    'live.lobby_hint': 'Wait until your teacher releases the first task.',
    'live.step_of': 'Task {current} of {total}',
    'live.waiting_step': 'This task is not released yet.',
    'live.done_title': 'Live session ended',
    'live.done_hint': 'Thanks for joining! This page stays reachable — you can come back later with your name to see your result.',
    'live.done_review': 'Your result (all pages)',
    'live.done_url': 'Link of this live session',
    'live.score_label': 'Your score so far',
    'live.saved': 'Saved',
    'live.saving': 'Saving …',
    'live.connection_lost': 'Connection lost — retrying …',
    'live.audio_started': 'Your teacher is playing the audio now',
    'live.submitted': 'Submitted — wait for the next task.',
    'live.error_title': 'Something went wrong',
    'live.audio_disabled': 'Audio is locked by the teacher.',
    'live.audio_limit': 'You have played the audio {count}× — the limit is reached.',
    'live.time_up': 'Time is up for this page.',
    'live.timer_label': 'Time left',
  },
});

initLocale();

const app = qs('#app');
const titleEl = qs('#activity-title');
const pinChip = qs('#header-pin-chip');
const saveStatusEl = qs('#save-status');
const countdownEl = qs('#live-countdown');
const announcer = qs('#announcer');

const CODE = (window.location.pathname.match(/^\/l\/([A-Za-z0-9]+)/) || [])[1] || '';
const TOKEN_KEY = `ow_lt_${CODE}`;

const state = {
  screen: 'loading',
  code: CODE,
  token: null,
  session: null,
  step: null,
  items: [],
  answers: {},
  results: {},
  participant: null,
  pendingName: '',
  error: null,
  audioPolicy: { broadcast: true, pupilPlay: true, maxPlays: null },
  reveal: { show: false, items: {} },
  myPlays: {},
};

let countdownTimer = null;

const views = new Map();
const saveTimers = new Map();

function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
function setToken(token) {
  state.token = token;
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* private mode */
  }
}
function tokenHeaders() {
  return state.token ? { 'X-Live-Token': state.token } : {};
}

function announce(text) {
  if (announcer) announcer.textContent = text;
}

function setSaveStatus(text) {
  if (!saveStatusEl) return;
  saveStatusEl.hidden = !text;
  saveStatusEl.textContent = text || '';
}

function setTitle(title) {
  if (titleEl) {
    titleEl.hidden = !title;
    titleEl.textContent = title || '';
  }
  document.title = title ? `OpenWidgets — ${title}` : 'OpenWidgets — Live';
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

let eventSource = null;
function connectStream() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (!state.token) return;
  eventSource = new EventSource(`/api/live/participant/stream?token=${encodeURIComponent(state.token)}`);
  eventSource.onmessage = (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    handleStreamEvent(data);
  };
  eventSource.onerror = () => {
    toast(t('live.connection_lost'), 'warning');
  };
}

function handleStreamEvent(data) {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'snapshot' || data.type === 'step') {
    const hadStep = state.step && state.step.id;
    state.session = data.session || state.session;
    state.step = data.step || null;
    state.items = Array.isArray(data.items) ? data.items : state.items;
    if (data.participant) state.participant = data.participant;
    if (data.session && data.session.audioPolicy) state.audioPolicy = data.session.audioPolicy;
    if (data.audioPolicy) state.audioPolicy = data.audioPolicy;
    if (data.session && data.session.stepExpiresAt !== undefined) startCountdown(data.session.stepExpiresAt);
    if (data.step && data.step.layout) state.step = { ...state.step, layout: data.step.layout };
    if (Array.isArray(data.responses)) {
      for (const entry of data.responses) {
        if (!entry || !entry.itemId) continue;
        state.answers[entry.itemId] = entry.response;
        if (entry.result) state.results[entry.itemId] = entry.result;
      }
    }
    if (Array.isArray(data.myPlays) || (data.myPlays && typeof data.myPlays === 'object')) {
      state.myPlays = data.myPlays;
    }
    if (data.type === 'step') {
      // New page released: reset answers of items not on this page, keep own.
      const ids = new Set(state.items.map((item) => item.id));
      for (const key of Object.keys(state.answers)) {
        if (!ids.has(key)) delete state.answers[key];
      }
      if (data.session && data.session.stepExpiresAt) startCountdown(data.session.stepExpiresAt);
      else startCountdown(null);
      if (state.step && hadStep !== state.step.id) announce(`${t('live.step_of', { current: String((state.step.index || 0) + 1), total: String(state.session.stepCount || '') })}: ${state.step.title || ''}`);
    }
    state.screen = state.session && state.session.status === 'done' ? 'done' : state.session && state.session.status === 'live' ? 'player' : 'lobby';
    renderScreen();
  } else if (data.type === 'audio') {
    // Broadcast only plays on student devices when the policy allows it.
    if (state.audioPolicy.broadcast === false) return;
    handleAudioBroadcast(data);
  } else if (data.type === 'audioPolicy') {
    state.audioPolicy = data.policy || state.audioPolicy;
    applyAudioPolicy();
  } else if (data.type === 'timer') {
    startCountdown(data.expiresAt || null);
  } else if (data.type === 'response') {
    if (data.participantId && state.participant && data.participantId === state.participant.id && data.itemId) {
      // A check pushes the pupil's own results (possibly with per-part
      // detail) even when instant feedback is off; a plain autosave while
      // feedback is off arrives with result: null and clears nothing.
      if (data.result) state.results[data.itemId] = data.result;
      applyResultToView(data.itemId, data.result);
      if (typeof data.score === 'number') {
        state.participant = { ...(state.participant || {}), score: data.score, maxScore: data.maxScore };
      }
      updateScoreHeader();
    }
  } else if (data.type === 'reveal') {
    // Teacher shows/hides solutions: re-render with showAnswers. The server
    // sends human-readable solution lines for revealed items (never config
    // answer keys) — merge them into the item payloads before re-rendering.
    state.reveal = data.reveal || { show: !!data.show, items: {} };
    if (data.solutions && typeof data.solutions === 'object') {
      for (const item of state.items) {
        if (state.reveal.show || state.reveal.items[item.id] === true) {
          if (data.solutions[item.id]) item.solution = data.solutions[item.id];
        } else {
          delete item.solution;
        }
      }
    } else {
      for (const item of state.items) {
        if (!(state.reveal.show || state.reveal.items[item.id] === true)) delete item.solution;
      }
    }
    if (state.screen === 'player' || state.screen === 'done') renderScreen();
  } else if (data.type === 'feedback') {
    // Teacher toggled instant feedback for this session: remember it; saves
    // from now on simply stop returning per-item results.
    if (state.session) state.session.instantFeedback = data.instantFeedback !== false;
    state.instantFeedback = data.instantFeedback !== false;
  } else if (data.type === 'done') {
    state.session = data.session || state.session;
    state.screen = 'done';
    renderScreen();
  }
}

function handleAudioBroadcast(data) {
  let audios = [...app.querySelectorAll('audio')];
  // targeted broadcast: only the audio of the given item
  if (data.itemId) {
    const section = app.querySelector(`[data-item-id="${CSS.escape(String(data.itemId))}"]`);
    audios = section ? [...section.querySelectorAll('audio')] : [];
  }
  if (!audios.length) return;
  for (const audio of audios) {
    if (data.action === 'play' || data.action === 'replay') {
      if (data.action === 'replay') audio.currentTime = 0;
      // mark as teacher-broadcast so the pupilPlay lock does not pause it
      audio.dataset.owBroadcast = '1';
      const attempt = audio.play();
      if (attempt && typeof attempt.catch === 'function') {
        attempt.catch(() => {
          // Autoplay blocked (no user gesture on this device yet): draw
          // attention to the player and retry on the pupil's next interaction.
          audio.classList.add('audio-attention');
          const retry = () => {
            document.removeEventListener('pointerdown', retry);
            document.removeEventListener('keydown', retry);
            audio.classList.remove('audio-attention');
            audio.play().catch(() => {});
          };
          document.addEventListener('pointerdown', retry);
          document.addEventListener('keydown', retry);
        });
      }
      setTimeout(() => { delete audio.dataset.owBroadcast; }, 2000);
    } else if (data.action === 'pause') {
      audio.pause();
    }
  }
  if (data.action !== 'pause') {
    toast(t('live.audio_started'), 'info');
    announce(t('live.audio_started'));
  }
}

// ---------------------------------------------------------------------------
// Audio policy (teacher-only vs broadcast, pupil self-play, replay limit)
// ---------------------------------------------------------------------------

function applyAudioPolicy() {
  const policy = state.audioPolicy || { broadcast: true, pupilPlay: true, maxPlays: null };
  for (const audio of app.querySelectorAll('audio')) {
    if (!policy.pupilPlay) {
      audio.controls = false;
      audio.setAttribute('controlsList', 'nodownload noplaybackrate');
      audio.addEventListener('play', (event) => {
        // teacher broadcast (play/replay from the control room) always wins
        if (audio.dataset.owBroadcast === '1') return;
        event.preventDefault();
        audio.pause();
        toast(t('live.audio_disabled'), 'warning');
      });
    }
  }
}

/** Count one self-initiated play against the server-side replay limit. */
async function countAudioPlay(audioEl, itemId) {
  const policy = state.audioPolicy || {};
  if (policy.pupilPlay === false) {
    audioEl.pause();
    toast(t('live.audio_disabled'), 'warning');
    return;
  }
  const local = (state.myPlays[itemId] || 0) + 1;
  state.myPlays[itemId] = local;
  if (policy.maxPlays !== null && policy.maxPlays !== undefined && local > policy.maxPlays) {
    audioEl.pause();
    audioEl.currentTime = 0;
    toast(t('live.audio_limit', { count: String(policy.maxPlays) }), 'warning');
    return;
  }
  try {
    const data = await post('/api/live/participant/audio-play', { itemId }, { headers: tokenHeaders() });
    if (data && data.allowed === false) {
      audioEl.pause();
      audioEl.currentTime = 0;
      toast(t('live.audio_limit', { count: String(data.maxPlays) }), 'warning');
    }
  } catch {
    /* offline — local count still applies */
  }
}

// ---------------------------------------------------------------------------
// Per-page timer countdown
// ---------------------------------------------------------------------------

function startCountdown(expiresAt) {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  if (!expiresAt || !countdownEl) {
    if (countdownEl) countdownEl.hidden = true;
    return;
  }
  const deadline = Date.parse(expiresAt);
  if (!Number.isFinite(deadline)) {
    countdownEl.hidden = true;
    return;
  }
  const tick = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      countdownEl.hidden = false;
      countdownEl.textContent = `⏱ 0:00`;
      if (countdownTimer) clearInterval(countdownTimer);
      countdownTimer = null;
      toast(t('live.time_up'), 'warning');
      announce(t('live.time_up'));
      return;
    }
    countdownEl.hidden = false;
    const totalSec = Math.ceil(remaining / 1000);
    const m = Math.floor(totalSec / 60);
    const s = String(totalSec % 60).padStart(2, '0');
    countdownEl.textContent = `⏱ ${m}:${s}`;
    countdownEl.title = t('live.timer_label');
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

/** True when a response carries no actual content (all strings empty). */
function isEmptyResponse(response) {
  const walk = (value) => {
    if (typeof value === 'string') return value.trim() !== '';
    if (Array.isArray(value)) return value.some(walk);
    if (value && typeof value === 'object') return Object.values(value).some(walk);
    return value !== null && value !== undefined && value !== false && value !== 0;
  };
  return !walk(response);
}

function captureAnswer(itemId) {
  const view = views.get(itemId);
  if (!view || !view.renderer || typeof view.renderer.getResponse !== 'function') return;
  const response = view.renderer.getResponse();
  // never auto-save empty responses (untouched gaps would count as "answered")
  if (state.answers[itemId] === undefined && isEmptyResponse(response)) return;
  state.answers[itemId] = response;
  scheduleSave(itemId);
}

function scheduleSave(itemId) {
  const existing = saveTimers.get(itemId);
  if (existing) clearTimeout(existing);
  saveTimers.set(itemId, setTimeout(() => saveItem(itemId), 600));
}

async function saveItem(itemId) {
  const view = views.get(itemId);
  if (!view) return;
  const response = view.renderer.getResponse();
  setSaveStatus(t('live.saving'));
  try {
    const data = await put(`/api/live/participant/responses/${encodeURIComponent(itemId)}`, { response }, { headers: tokenHeaders() });
    if (data && data.result) {
      state.results[itemId] = data.result;
      applyResultToView(itemId, data.result);
    }
    if (data && typeof data.score === 'number') {
      state.participant = { ...(state.participant || {}), score: data.score, maxScore: data.maxScore };
      updateScoreHeader();
    }
    setSaveStatus(t('live.saved'));
    setTimeout(() => setSaveStatus(''), 1200);
  } catch (error) {
    setSaveStatus('');
    if (error && error.code === 'item_locked') return; // page moved on
    toast(errorMessage(error), 'error');
  }
}

function applyResultToView(itemId, result) {
  const view = views.get(itemId);
  if (view && view.renderer && typeof view.renderer.setResult === 'function' && result) {
    view.renderer.setResult(result);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderScreen() {
  for (const view of views.values()) {
    try {
      if (view.renderer && typeof view.renderer.destroy === 'function') view.renderer.destroy();
    } catch {
      /* ignore */
    }
  }
  views.clear();
  if (!app) return;
  clear(app);
  if (pinChip) {
    pinChip.hidden = !state.code;
    pinChip.textContent = state.code || '';
  }
  setTitle(state.session ? state.session.activityTitle || state.session.title : '');
  switch (state.screen) {
    case 'loading':
      app.appendChild(h('div.loading-block', h('span.spinner', { 'aria-hidden': 'true' }), h('span', { text: t('live.loading') })));
      break;
    case 'join':
      app.appendChild(buildJoinScreen());
      break;
    case 'lobby':
      app.appendChild(buildLobbyScreen());
      break;
    case 'player':
      app.appendChild(buildPlayerScreen());
      applyAudioPolicy();
      attachPlayCounters();
      break;
    case 'done':
      app.appendChild(buildDoneScreen());
      break;
    default:
      app.appendChild(buildErrorScreen());
  }
}

function buildJoinScreen() {
  const session = state.session || {};
  const card = h('div.card.student-join');
  card.appendChild(h('p.student-join-eyebrow', { text: t('live.join_eyebrow') }));
  card.appendChild(h('h2.student-join-title', { text: session.activityTitle || session.title || 'Live' }));
  if (session.code) {
    card.appendChild(h('div.student-join-meta', h('span.badge', { text: `Code: ${session.code}` })));
  }
  const form = h('form.student-join-form', { novalidate: true });
  form.appendChild(h('p.student-join-hint', { text: t('live.join_hint') }));
  const field = h('div.field');
  field.appendChild(h('label.label', { htmlFor: 'live-name' }, h('span', { text: t('live.name_label') })));
  const input = h('input.input', {
    id: 'live-name',
    type: 'text',
    autocomplete: 'name',
    maxlength: 80,
    placeholder: t('live.name_placeholder'),
    value: state.pendingName || '',
  });
  field.appendChild(input);
  form.appendChild(field);
  const errorText = h('p.student-error-text', { id: 'live-error', role: 'alert', hidden: true });
  form.appendChild(errorText);
  const submitBtn = h('button.btn.btn-primary.btn-lg.btn-block', { type: 'submit' }, t('live.join_button'));
  form.appendChild(submitBtn);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = input.value.trim();
    state.pendingName = input.value;
    if (!name) {
      errorText.textContent = t('live.name_required');
      errorText.hidden = false;
      return;
    }
    submitBtn.disabled = true;
    try {
      const data = await post('/api/live/join', { code: state.code, name });
      setToken(data.token);
      applyJoinPayload(data);
      connectStream();
      renderScreen();
    } catch (error) {
      submitBtn.disabled = false;
      errorText.textContent = errorMessage(error);
      errorText.hidden = false;
    }
  });
  card.appendChild(form);
  return card;
}

function buildLobbyScreen() {
  const session = state.session || {};
  const wrap = h('div.card.student-join');
  wrap.appendChild(h('p.student-join-eyebrow', { text: t('live.join_eyebrow') }));
  wrap.appendChild(h('h2.student-join-title', { text: t('live.lobby_title') }));
  wrap.appendChild(h('p.student-join-hint', { text: `${session.activityTitle || session.title || ''} — ${t('live.lobby_hint')}` }));
  if (state.participant && state.participant.name) {
    wrap.appendChild(h('p.student-join-hint', { text: `${t('live.name_label')}: ${state.participant.name}` }));
  }
  wrap.appendChild(h('div.loading-block', h('span.spinner', { 'aria-hidden': 'true' })));
  return wrap;
}

/** Attach play counters to every audio element of the current step. */
function attachPlayCounters() {
  const policy = state.audioPolicy || {};
  app.querySelectorAll('audio').forEach((audio) => {
    if (audio.dataset.playCounted) return;
    audio.dataset.playCounted = '1';
    audio.addEventListener('play', () => {
      const section = audio.closest('[data-item-id]');
      const itemId = section ? section.dataset.itemId : null;
      if (itemId && policy.pupilPlay !== false) countAudioPlay(audio, itemId);
    });
  });
}

function buildPlayerScreen() {
  const wrap = h('div.student-player');
  const session = state.session || {};
  const step = state.step;

  const head = h('div.card.compact.live-step-head');
  head.appendChild(
    h('div.row.between.wrap.gap-2', [
      h('h2.card-title.mb-0', { text: step && step.title ? step.title : t('live.waiting_step') }),
      h('span.badge.badge-primary', {
        text: t('live.step_of', {
          current: formatNumber(((step && step.index) || 0) + 1),
          total: formatNumber(session.stepCount || 0),
        }),
      }),
    ]),
  );
  if (state.participant) {
    head.appendChild(
      h('p.small.muted.mb-0.mt-2', {
        text: `${t('live.score_label')}: ${formatNumber(Math.round(state.participant.score || 0))} / ${formatNumber(Math.round(state.participant.maxScore || 0))} — ${state.participant.name || ''}`,
      }),
    );
  }
  wrap.appendChild(head);

  if (!state.items.length) {
    wrap.appendChild(h('div.card.empty', h('p.empty-title', { text: t('live.waiting_step') })));
    return wrap;
  }

  // Audios always on top of the page — never next to the questions.
  const audioItems = state.items.filter(itemHasAudio);
  const restItems = state.items.filter((item) => !itemHasAudio(item));
  if (audioItems.length) {
    const strip = h('div.audio-strip');
    audioItems.forEach((item, index) => {
      const li = h('li');
      li.appendChild(createItemCard(item, index));
      strip.appendChild(li);
    });
    wrap.appendChild(strip);
  }

  // Split layout (reading pages): text left, tasks right — two columns on
  // landscape tablets, stacked on portrait/phones.
  const layout = resolvePageLayout({ layout: (step && step.layout) || 'auto', itemIds: restItems.map((i) => i.id).concat(audioItems.map((i) => i.id)) }, state.items);
  if (layout === 'split') {
    const texts = restItems.filter((item) => item.type === 'text' && !(Number(item.points) > 0));
    const tasks = restItems.filter((item) => !(item.type === 'text' && !(Number(item.points) > 0)));
    const grid = h('div.split-page');
    const left = h('div.split-left');
    const leftList = h('ul.student-items.compact');
    texts.forEach((item, index) => {
      const li = h('li');
      li.appendChild(createItemCard(item, index));
      leftList.appendChild(li);
    });
    left.appendChild(leftList);
    const right = h('div.split-right');
    const rightList = h('ul.student-items.compact');
    tasks.forEach((item, index) => {
      const li = h('li');
      li.appendChild(createItemCard(item, index));
      rightList.appendChild(li);
    });
    right.appendChild(rightList);
    grid.appendChild(left);
    grid.appendChild(right);
    wrap.appendChild(grid);
    return wrap;
  }

  const list = h('ul.student-items.compact');
  restItems.forEach((item, index) => {
    const li = h('li');
    li.appendChild(createItemCard(item, index));
    list.appendChild(li);
  });
  wrap.appendChild(list);
  return wrap;
}

function updateScoreHeader() {
  const head = qs('.live-step-head p.small.muted', app);
  if (head && state.participant) {
    head.textContent = `${t('live.score_label')}: ${formatNumber(Math.round(state.participant.score || 0))} / ${formatNumber(Math.round(state.participant.maxScore || 0))} — ${state.participant.name || ''}`;
  }
}

function createItemCard(item, index, readOnly = false) {
  const section = h('section.card.student-item', {
    id: `item-${item.id}`,
    tabindex: -1,
    dataset: { itemId: item.id },
  });
  const head = h('div.student-item-head');
  head.appendChild(h('span.student-item-number', { 'aria-hidden': 'true', text: String(index + 1) }));
  const content = h('div.student-item-content');
  section.appendChild(head);
  section.appendChild(content);

  const reveal = state.reveal || { show: false, items: {} };
  const revealed = reveal.show === true || reveal.items[item.id] === true;
  const renderer = mountItem(content, {
    item,
    response: state.answers[item.id] === undefined ? null : state.answers[item.id],
    mode: readOnly ? 'review' : 'student',
    locale: getLocale(),
    seed: item.id,
    disabled: readOnly,
    result: state.results[item.id] || null,
    showAnswers: revealed,
    // server-provided solution lines, only present on revealed items
    answerText: revealed && Array.isArray(item.solution) ? item.solution : [],
    settings: (state.session && state.session.settings) || state.settings || {},
  });
  views.set(item.id, { item, section, content, renderer });

  if (readOnly) return section;

  const handler = () => captureAnswer(item.id);
  for (const eventName of ['input', 'change', 'click', 'keyup', 'pointerup']) {
    content.addEventListener(eventName, handler, true);
  }
  content.addEventListener(
    'focusout',
    () => {
      captureAnswer(item.id);
      const timer = saveTimers.get(item.id);
      if (timer) {
        clearTimeout(timer);
        saveTimers.delete(item.id);
      }
      saveItem(item.id);
    },
    true,
  );
  return section;
}

function buildDoneScreen() {
  const wrap = h('div');
  const card = h('div.card.student-join');
  card.appendChild(h('h2.student-join-title', { text: t('live.done_title') }));
  card.appendChild(h('p.student-join-hint', { text: t('live.done_hint') }));
  if (state.participant) {
    card.appendChild(
      h('p.student-join-hint', {
        text: `${t('live.score_label')}: ${formatNumber(Math.round(state.participant.score || 0))} / ${formatNumber(Math.round(state.participant.maxScore || 0))} — ${state.participant.name || ''}`,
      }),
    );
  }
  if (state.session && state.session.url) {
    card.appendChild(h('p.student-join-hint.small', { text: `${t('live.done_url')}: ${state.session.url}` }));
  }
  wrap.appendChild(card);

  // Read-only review of all pages with the participant's own results — the
  // unique /l/<code> URL stays reachable after the session ended.
  if (Array.isArray(state.items) && state.items.length) {
    const review = h('div.student-player.mt-3');
    review.appendChild(h('h3.card-title', t('live.done_review')));
    const list = h('ul.student-items.compact');
    state.items.forEach((item, index) => {
      const li = h('li');
      li.appendChild(createItemCard(item, index, true));
      list.appendChild(li);
    });
    review.appendChild(list);
    wrap.appendChild(review);
  }
  return wrap;
}

function buildErrorScreen() {
  const wrap = h('div.card.student-join');
  wrap.appendChild(h('h2.student-join-title', { text: t('live.error_title') }));
  wrap.appendChild(h('p.student-join-hint', { text: String(state.error || '') }));
  const retry = h('button.btn.btn-primary', { type: 'button' }, t('live.join_button'));
  retry.addEventListener('click', () => boot());
  wrap.appendChild(retry);
  return wrap;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function applyJoinPayload(data) {
  state.session = data.session || null;
  state.step = data.step || null;
  state.items = Array.isArray(data.items) ? data.items : [];
  state.participant = data.participant || null;
  if (data.session && data.session.audioPolicy) state.audioPolicy = data.session.audioPolicy;
  if (data.audioPolicy) state.audioPolicy = data.audioPolicy;
  if (data.reveal) state.reveal = data.reveal;
  else if (data.session && data.session.reveal) state.reveal = data.session.reveal;
  if (data.myPlays && typeof data.myPlays === 'object') state.myPlays = data.myPlays;
  if (Array.isArray(data.responses)) {
    for (const entry of data.responses) {
      if (!entry || !entry.itemId) continue;
      state.answers[entry.itemId] = entry.response;
      if (entry.result) state.results[entry.itemId] = entry.result;
    }
  }
  if (data.session && data.session.stepExpiresAt) startCountdown(data.session.stepExpiresAt);
  state.screen = state.session && state.session.status === 'done' ? 'done' : state.session && state.session.status === 'live' ? 'player' : 'lobby';
}

async function boot() {
  if (!CODE) {
    state.screen = 'error';
    state.error = 'invalid_code';
    renderScreen();
    return;
  }
  state.screen = 'loading';
  renderScreen();
  const token = getToken();
  if (token) {
    try {
      state.token = token;
      const data = await get('/api/live/participant', { headers: tokenHeaders() });
      applyJoinPayload(data);
      renderScreen();
      connectStream();
      return;
    } catch (error) {
      if (error && error.code === 'invalid_live_token') {
        try {
          localStorage.removeItem(TOKEN_KEY);
        } catch {
          /* ignore */
        }
        state.token = null;
      }
      // fall through to public info + join screen
    }
  }
  try {
    const info = await get(`/api/live/${encodeURIComponent(CODE)}`);
    state.session = info.session || null;
    state.screen = 'join';
  } catch (error) {
    state.screen = 'error';
    state.error = errorMessage(error);
  }
  renderScreen();
}

applyI18n();
boot();
