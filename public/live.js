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
    'live.done_hint': 'Danke fürs Mitmachen! Du kannst dieses Fenster schließen.',
    'live.score_label': 'Dein Zwischenergebnis',
    'live.saved': 'Gespeichert',
    'live.saving': 'Speichert …',
    'live.connection_lost': 'Verbindung verloren — versuche es erneut …',
    'live.audio_started': 'Die Lehrkraft spielt gerade das Audio ab',
    'live.submitted': 'Abgegeben — warte auf die nächste Aufgabe.',
    'live.error_title': ' etwas ist schiefgelaufen',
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
    'live.done_hint': 'Thanks for joining! You can close this window.',
    'live.score_label': 'Your score so far',
    'live.saved': 'Saved',
    'live.saving': 'Saving …',
    'live.connection_lost': 'Connection lost — retrying …',
    'live.audio_started': 'Your teacher is playing the audio now',
    'live.submitted': 'Submitted — wait for the next task.',
    'live.error_title': 'Something went wrong',
  },
});

initLocale();

const app = qs('#app');
const titleEl = qs('#activity-title');
const pinChip = qs('#header-pin-chip');
const saveStatusEl = qs('#save-status');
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
};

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
    if (Array.isArray(data.responses)) {
      for (const entry of data.responses) {
        if (!entry || !entry.itemId) continue;
        state.answers[entry.itemId] = entry.response;
        if (entry.result) state.results[entry.itemId] = entry.result;
      }
    }
    if (data.type === 'step') {
      // New page released: reset answers of items not on this page, keep own.
      const ids = new Set(state.items.map((item) => item.id));
      for (const key of Object.keys(state.answers)) {
        if (!ids.has(key)) delete state.answers[key];
      }
      if (state.step && hadStep !== state.step.id) announce(`${t('live.step_of', { current: String((state.step.index || 0) + 1), total: String(state.session.stepCount || '') })}: ${state.step.title || ''}`);
    }
    state.screen = state.session && state.session.status === 'done' ? 'done' : state.session && state.session.status === 'live' ? 'player' : 'lobby';
    renderScreen();
  } else if (data.type === 'audio') {
    handleAudioBroadcast(data);
  } else if (data.type === 'response') {
    if (data.participantId && state.participant && data.participantId === state.participant.id && data.itemId) {
      state.results[data.itemId] = data.result;
      applyResultToView(data.itemId, data.result);
      updateScoreHeader();
    }
  } else if (data.type === 'done') {
    state.session = data.session || state.session;
    state.screen = 'done';
    renderScreen();
  }
}

function handleAudioBroadcast(data) {
  const audios = [...app.querySelectorAll('audio')];
  if (!audios.length) return;
  for (const audio of audios) {
    if (data.action === 'play' || data.action === 'replay') {
      if (data.action === 'replay') audio.currentTime = 0;
      audio.play().catch(() => {});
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
// Saving
// ---------------------------------------------------------------------------

function captureAnswer(itemId) {
  const view = views.get(itemId);
  if (!view || !view.renderer || typeof view.renderer.getResponse !== 'function') return;
  const response = view.renderer.getResponse();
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

  const list = h('ul.student-items.compact');
  state.items.forEach((item, index) => {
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

function createItemCard(item, index) {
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

  const renderer = mountItem(content, {
    item,
    response: state.answers[item.id] === undefined ? null : state.answers[item.id],
    mode: 'student',
    locale: getLocale(),
    seed: item.id,
    disabled: false,
    result: state.results[item.id] || null,
  });
  views.set(item.id, { item, section, content, renderer });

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
  const wrap = h('div.card.student-join');
  wrap.appendChild(h('h2.student-join-title', { text: t('live.done_title') }));
  wrap.appendChild(h('p.student-join-hint', { text: t('live.done_hint') }));
  if (state.participant) {
    wrap.appendChild(
      h('p.student-join-hint', {
        text: `${t('live.score_label')}: ${formatNumber(Math.round(state.participant.score || 0))} / ${formatNumber(Math.round(state.participant.maxScore || 0))}`,
      }),
    );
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
  if (Array.isArray(data.responses)) {
    for (const entry of data.responses) {
      if (!entry || !entry.itemId) continue;
      state.answers[entry.itemId] = entry.response;
      if (entry.result) state.results[entry.itemId] = entry.result;
    }
  }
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
