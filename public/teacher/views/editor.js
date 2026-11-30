// #/edit?id= — activity authoring: item list, generated config forms, live
// preview, settings and debounced autosave with revision-conflict handling.
import { get, put, post, uploadAsset, ApiError, errorMessage } from '/lib/api.js';
import { h, clear, toast, confirmDialog, debounce, modal } from '/lib/dom.js';
import { t, getLocale } from '/lib/i18n.js';
import { icon } from '/lib/icons.js';
import {
  parseDefinition,
  relativeSavedLabel,
  assetUrl,
  rememberAssetUrl,
  libraryAssets,
  fetchAssetLibrary,
  formatBytes,
} from '../lib/core.js';
import {
  loadPalette,
  createItem,
  normalizeItemForEditor,
  editSchemaFor,
  typeLabel,
  typeEmoji,
  categoryLabel,
  isScoreableType,
  hasSharedRegistry,
  regenerateItemIds,
  newItemId,
} from '../lib/items.js';
import { renderConfigForm } from '../lib/fields.js';
import { mountItemSafe } from '../lib/preview.js';
import { openPublishDialog } from '../lib/dialogs.js';
import { openAiWizard } from '../lib/ai-wizard.js';
import { paletteEntry } from '../lib/items.js';

const SAVE_DEBOUNCE_MS = 1200;
const PREVIEW_DEBOUNCE_MS = 350;

function defaultSettings() {
  return {
    instantFeedback: true,
    shuffleItems: false,
    showResults: true,
    allowReview: true,
    showAnswers: false,
    warnUnanswered: true,
    timeLimitMinutes: null,
    requireName: true,
    practice: false,
    pagesMode: 'free',
    pageMinPercent: 80,
    nameRejoin: true,
    defaultPageLayout: 'auto',
    accessibility: { tts: true, starQuestions: true, fontScale: true, lrs: false },
  };
}

function deepClone(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* fall through to JSON clone */
    }
  }
  return JSON.parse(JSON.stringify(value));
}

export async function mount(root, ctx) {
  const activityId = String(ctx.params.get('id') || '').trim();
  ctx.setTitle(t('teacher.edit_title'));
  if (!activityId) {
    ctx.navigate('/teacher/dashboard', { replace: true });
    return () => {};
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  const state = {
    revision: 1,
    status: 'draft',
    updatedAt: null,
    doc: {
      title: '',
      description: '',
      template: 'worksheet',
      locale: getLocale(),
      settings: defaultSettings(),
      items: [],
      pages: null,
    },
    selectedItemId: null,
    collapsed: new Set(),
    saveState: 'saved',
    lastSavedAt: null,
    dirty: false,
    conflict: false,
    validationErrors: [],
    palette: [],
    paletteReady: false,
    loading: true,
    loadError: null,
  };

  let disposed = false;
  let saveChain = Promise.resolve();
  let previewToken = 0;
  let previewInstance = null;

  const saveDebounced = debounce(() => {
    requestSave();
  }, SAVE_DEBOUNCE_MS);
  const previewDebounced = debounce(() => {
    renderPreview();
  }, PREVIEW_DEBOUNCE_MS);

  const wrapper = h('div.editor-view');
  clear(root);
  root.appendChild(wrapper);

  let toolbarHost = null;
  let saveStatusEl = null;
  let errorsHost = null;
  let mainHost = null;
  let sideHost = null;
  let metaHost = null;
  let paletteHost = null;
  let itemListHost = null;
  let previewHost = null;
  let previewInfoHost = null;
  let settingsHost = null;
  let pagesHost = null;

  ctx.onLocaleChange(() => {
    if (!disposed) renderAll();
  });

  // -------------------------------------------------------------------------
  // Data loading
  // -------------------------------------------------------------------------

  function applyActivity(activity) {
    const definition = parseDefinition(activity.definition) || {};
    const settings = { ...defaultSettings(), ...(definition.settings || {}) };
    settings.accessibility = { ...defaultSettings().accessibility, ...((definition.settings && definition.settings.accessibility) || {}) };
    state.revision = Number(activity.revision) || 1;
    state.status = activity.status || 'draft';
    state.updatedAt = activity.updatedAt || null;
    state.doc = {
      title: activity.title !== undefined && activity.title !== null ? activity.title : definition.title || '',
      description: activity.description !== undefined && activity.description !== null ? activity.description : definition.description || '',
      template: activity.template || definition.template || 'worksheet',
      locale: activity.locale || definition.locale || getLocale(),
      settings,
      items: (Array.isArray(definition.items) ? definition.items : []).map(normalizeItemForEditor),
      pages: Array.isArray(definition.pages)
        ? definition.pages.map((page) => ({ id: page.id, title: page.title || '', itemIds: [...(page.itemIds || [])] }))
        : null,
    };
    for (const item of state.doc.items) {
      if (!isScoreableType(item.type)) item.points = 0;
    }
    state.selectedItemId = state.doc.items.length ? state.doc.items[0].id : null;
    state.lastSavedAt = activity.updatedAt || null;
  }

  async function loadActivity() {
    state.loading = true;
    state.loadError = null;
    renderAll();
    try {
      const data = await get(`/api/activities/${encodeURIComponent(activityId)}`, { signal: ctx.signal });
      if (disposed) return;
      if (!data || !data.activity) throw new Error('missing_activity');
      applyActivity(data.activity);
      state.dirty = false;
      setSaveState('saved');
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (disposed) return;
      state.loadError = error;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)) throw error;
    } finally {
      if (!disposed) {
        state.loading = false;
        renderAll();
      }
    }
  }

  async function loadPaletteData() {
    try {
      state.palette = await loadPalette();
    } catch {
      state.palette = [];
    } finally {
      state.paletteReady = true;
      if (!disposed) renderAll();
    }
  }

  // -------------------------------------------------------------------------
  // Autosave
  // -------------------------------------------------------------------------

  function setSaveState(value) {
    state.saveState = value;
    updateSaveStatus();
  }

  function updateSaveStatus() {
    if (!saveStatusEl) return;
    clear(saveStatusEl);
    saveStatusEl.className = `save-state save-${state.saveState}`;
    saveStatusEl.setAttribute('aria-live', 'polite');
    if (state.saveState === 'saving') {
      saveStatusEl.append(h('span.spinner.spinner-sm', { 'aria-hidden': 'true' }), h('span', t('common.saving')));
    } else if (state.saveState === 'pending') {
      saveStatusEl.append(h('span.save-dot', { 'aria-hidden': 'true' }), h('span', t('teacher.unsaved')));
    } else if (state.saveState === 'error') {
      saveStatusEl.append(h('span', { html: icon('warning', { size: 15 }) }), h('span', t('teacher.save_failed')));
    } else if (state.saveState === 'conflict') {
      saveStatusEl.append(h('span', { html: icon('warning', { size: 15 }) }), h('span', t('teacher.save_conflict_short')));
    } else {
      const label = state.lastSavedAt ? `${t('common.saved')} · ${relativeSavedLabel(state.lastSavedAt)}` : t('common.saved');
      saveStatusEl.append(h('span', { html: icon('checkCircle', { size: 15 }) }), h('span', label));
    }
  }

  function buildPayload() {
    const doc = state.doc;
    const definition = {
      v: 1,
      template: doc.template,
      title: doc.title,
      description: doc.description,
      locale: doc.locale,
      settings: doc.settings,
      items: doc.items,
      pages: Array.isArray(doc.pages) && doc.pages.length > 0 ? doc.pages : null,
    };
    return {
      title: doc.title,
      description: doc.description,
      template: doc.template,
      locale: doc.locale,
      definition,
      revision: state.revision,
    };
  }

  function scheduleChange() {
    if (state.conflict) {
      setSaveState('conflict');
      return;
    }
    state.dirty = true;
    setSaveState('pending');
    saveDebounced();
    previewDebounced();
  }

  function requestSave() {
    saveChain = saveChain.then(saveOnce, saveOnce);
    return saveChain;
  }

  async function saveOnce() {
    // No `disposed` guard: navigating away flushes a pending edit through the
    // save chain (the view is gone but the PUT is still valid).
    if (state.conflict || !state.dirty) return;
    state.dirty = false;
    const payload = buildPayload();
    setSaveState('saving');
    try {
      const data = await put(`/api/activities/${encodeURIComponent(activityId)}`, payload);
      const activity = data && data.activity;
      if (activity) {
        state.revision = Number(activity.revision) || state.revision;
        state.updatedAt = activity.updatedAt || new Date().toISOString();
      } else {
        state.revision += 1;
      }
      state.lastSavedAt = state.updatedAt || new Date().toISOString();
      state.validationErrors = [];
      renderErrors();
      setSaveState(state.dirty ? 'pending' : 'saved');
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (error instanceof ApiError && error.status === 401) throw error;
      if (error instanceof ApiError && error.code === 'revision_conflict') {
        state.conflict = true;
        state.dirty = false;
        setSaveState('conflict');
        renderErrors();
        return;
      }
      if (error instanceof ApiError && error.code === 'validation_failed') {
        state.validationErrors = Array.isArray(error.details) ? error.details : [];
        state.dirty = true;
        setSaveState('error');
        renderErrors();
        return;
      }
      state.dirty = true;
      setSaveState('error');
      toast(errorMessage(error), 'error');
    }
    if (state.dirty && !state.conflict) requestSave();
  }

  async function flushSave() {
    saveDebounced.cancel();
    if (state.conflict) return false;
    if (state.dirty || state.saveState === 'saving') requestSave();
    await saveChain;
    return !state.conflict && !state.dirty;
  }

  async function reloadFromServer({ confirm = true } = {}) {
    if (confirm) {
      const ok = await confirmDialog({
        title: t('teacher.reload_title'),
        message: t('teacher.reload_confirm'),
        confirmLabel: t('teacher.reload'),
        danger: true,
      });
      if (!ok) return;
    }
    state.conflict = false;
    saveDebounced.cancel();
    await loadActivity();
  }

  // -------------------------------------------------------------------------
  // Rendering: shell
  // -------------------------------------------------------------------------

  function renderAll() {
    if (disposed) return;
    clear(wrapper);
    if (state.loading) {
      wrapper.appendChild(
        h('div.loading-block', { role: 'status' }, h('span.spinner', { 'aria-hidden': 'true' }), h('span', t('common.loading'))),
      );
      return;
    }
    if (state.loadError) {
      wrapper.appendChild(
        h(
          'div.card.error-card',
          h('h2', t('teacher.load_failed')),
          h('p.muted', errorMessage(state.loadError)),
          h(
            'div.row.gap-2',
            h('button.btn.btn-primary', { type: 'button', on: { click: () => loadActivity() } }, t('common.retry')),
            h('a.btn.btn-secondary', { href: '/teacher/dashboard' }, t('teacher.back_to_dashboard')),
          ),
        ),
      );
      return;
    }

    wrapper.classList.add('editor-studio');
    buildStudioHeader();
    buildStudioSubheader();

    errorsHost = h('div.editor-errors');
    wrapper.appendChild(errorsHost);
    renderErrors();

    const layout = h('div.editor-studio-layout');
    mainHost = h('div.editor-main');
    sideHost = h('aside.editor-side');
    layout.append(mainHost, sideHost);
    wrapper.appendChild(layout);

    buildScopeCard();
    itemListHost = h('div.item-list');
    mainHost.appendChild(itemListHost);
    renderItemList();
    buildPaletteCard();
    buildSide();
  }

  // -------------------------------------------------------------------------
  // Studio shell: header + sticky sub-header (Lehrplan Studio redesign)
  // -------------------------------------------------------------------------

  function initialsOf(user) {
    const name = String((user && (user.name || user.email)) || '').trim();
    if (!name) return 'OW';
    const parts = name.split(/\s+/).filter(Boolean);
    return ((parts[0] && parts[0][0]) + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  async function publishFlow() {
    const saved = await flushSave();
    if (state.conflict) {
      toast(t('teacher.resolve_conflict_first'), 'warning');
      return;
    }
    if (!saved) {
      toast(t('teacher.save_failed'), 'warning');
      return;
    }
    await openPublishDialog({
      activityId,
      defaultTitle: state.doc.title,
      onPublished: () => {
        state.status = 'published';
        renderAll();
      },
    });
  }

  function openTab(path) {
    window.open(path, '_blank', 'noopener');
  }

  function buildStudioHeader() {
    saveStatusEl = h('span.save-state');
    const header = h('header.studio-header.editor-toolbar.no-print');
    const brand = h(
      'a.brand',
      { href: '/teacher/dashboard', 'data-nav': 'dashboard' },
      h('span.brand-mark', 'OW'),
      h('span.brand-name', 'OpenWidgets'),
    );
    const statusChip = h(
      `span.status-chip.${state.status === 'published' ? 'published' : ''}`,
      state.status === 'published' ? t('studio.published') : t('studio.draft'),
    );
    const docTitle = h('span.doc-title.editor-heading', { title: state.doc.title || '' }, state.doc.title || t('teacher.untitled'));
    const nav = h(
      'nav.studio-nav',
      { 'aria-label': t('studio.nav_editor') },
      h('a', { href: '/teacher/dashboard', 'data-nav': 'dashboard' }, t('studio.nav_overview')),
      h('a', { href: '#', class: 'is-active', 'aria-current': 'page', on: { click: (e) => e.preventDefault() } }, t('studio.nav_editor')),
      h('a', { href: `/teacher/print?activity=${encodeURIComponent(activityId)}`, target: '_blank', rel: 'noopener' }, t('studio.nav_preview_print')),
      h('a', { href: `/teacher/assignment?id=${encodeURIComponent(activityId)}`, 'data-nav': 'assignment' }, t('studio.nav_results')),
    );
    const historyBtn = h(
      'button.btn.btn-ghost.btn-icon.btn-sm',
      { type: 'button', title: t('teacher.history'), on: { click: () => ctx.navigate('/teacher/history') } },
      h('span', { html: icon('history', { size: 20 }) }),
    );
    const previewBtn = h(
      'button.btn.btn-secondary.btn-sm.worksheet-preview-button',
      { type: 'button', title: t('teacher.preview_worksheet_hint'), on: { click: () => openTab(`/teacher/preview?activity=${encodeURIComponent(activityId)}`) } },
      h('span', { html: icon('eye', { size: 16 }) }),
      h('span', t('studio.student_view')),
    );
    const publishBtn = h(
      'button.btn.btn-primary.btn-sm',
      { type: 'button', on: { click: () => publishFlow() } },
      h('span', { html: icon('publish', { size: 16 }) }),
      h('span', t('studio.publish')),
    );
    header.append(
      h('div.studio-header-left', { style: 'display:flex;align-items:center;gap:12px;min-width:0;' }, [
        brand,
        h('span.v-divider'),
        h('div.doc-title-wrap', [docTitle, statusChip, saveStatusEl]),
      ]),
      nav,
      h('div.studio-header-actions', [historyBtn, previewBtn, publishBtn, h('span.studio-avatar', initialsOf(ctx.user))]),
    );
    wrapper.appendChild(header);
    updateSaveStatus();
  }

  const STUDIO_CATEGORIES = [
    { key: 'structure', anchor: 'cat-structure', labelKey: 'studio.cat_structure', color: '#64748b', colClass: 'col-structure' },
    { key: 'assessment', anchor: 'cat-assessment', labelKey: 'studio.cat_assessment', color: '#059669', colClass: 'col-assessment' },
    { key: 'interactive', anchor: 'cat-interactive', labelKey: 'studio.cat_interactive', color: '#3525cd', colClass: 'col-interactive' },
    { key: 'manual', anchor: 'cat-manual', labelKey: 'studio.cat_manual', color: '#7c3aed', colClass: 'col-manual' },
  ];

  /** Map any registry category onto the four studio columns. */
  function studioCategory(cat) {
    if (cat === 'content' || cat === 'structure') return 'structure';
    if (cat === 'assessment' || cat === 'interactive' || cat === 'manual') return cat;
    return 'assessment';
  }

  function itemCategory(item) {
    const entry = paletteEntry(item.type);
    return studioCategory((entry && entry.category) || 'assessment');
  }

  function buildStudioSubheader() {
    const sub = h('div.studio-subheader.no-print');
    const settings = state.doc.settings;

    // left: breadcrumb chip + page pills
    const crumb = h(
      'span.crumb-chip',
      h('span.material-symbols-outlined', { style: 'font-size:16px;color:var(--primary);' }, 'menu_book'),
      state.doc.template === 'quiz' ? t('teacher.template_quiz') : t('teacher.template_worksheet'),
    );
    const pills = h('div.page-pills');
    const pages = Array.isArray(state.doc.pages) ? state.doc.pages : null;
    if (pages) {
      pages.forEach((page, index) => {
        const count = (page.itemIds || []).length;
        const pill = h(
          'button.page-pill',
          {
            type: 'button',
            title: page.title || `${t('studio.page', { n: index + 1 })}`,
            on: {
              click: () => {
                const firstId = (page.itemIds || [])[0];
                const node = firstId && itemListHost && itemListHost.querySelector(`[data-item-id="${firstId}"]`);
                if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ behavior: 'smooth', block: 'center' });
              },
            },
          },
          h('span.dot'),
          h('span', page.title || t('studio.page', { n: index + 1 })),
          h('span.count', t('studio.page_tasks', { n: count })),
        );
        pills.appendChild(pill);
      });
      const addPage = h(
        'button.page-add',
        {
          type: 'button',
          title: t('studio.add_page'),
          on: {
            click: () => {
              if (!Array.isArray(state.doc.pages)) state.doc.pages = [];
              state.doc.pages.push({ id: `pg${Date.now().toString(36)}${state.doc.pages.length}`, title: t('teacher.page_default_title'), itemIds: [] });
              scheduleChange();
              renderPages();
              buildStudioSubheaderRefresh();
            },
          },
        },
        h('span.material-symbols-outlined', { style: 'font-size:18px;' }, 'add'),
      );
      pills.appendChild(addPage);
    }

    // right: mode toggle (Übung/Prüfung), KI, settings, print, deploy
    const modeToggle = h('div.mode-toggle');
    const practiceBtn = h(
      'button',
      {
        type: 'button',
        class: settings.practice ? 'is-active' : '',
        on: {
          click: () => {
            settings.practice = true;
            scheduleChange();
            buildStudioSubheaderRefresh();
          },
        },
      },
      h('span.material-symbols-outlined', { style: 'font-size:15px;' }, 'edit_note'),
      t('studio.mode_practice'),
    );
    const examBtn = h(
      'button',
      {
        type: 'button',
        class: !settings.practice ? 'is-active' : '',
        on: {
          click: () => {
            settings.practice = false;
            if (!settings.timeLimitMinutes) settings.timeLimitMinutes = 45;
            scheduleChange();
            buildStudioSubheaderRefresh();
          },
        },
      },
      h('span.material-symbols-outlined', { style: 'font-size:15px;' }, 'timer'),
      t('studio.mode_exam'),
      settings.timeLimitMinutes && !settings.practice
        ? h('span.exam-min', `${settings.timeLimitMinutes}′`)
        : null,
    );
    modeToggle.append(practiceBtn, examBtn);

    const aiBtn = h(
      'button.btn.btn-sm.btn-ai',
      { type: 'button', title: t('studio.ai_generate'), on: { click: () => openAiWizard({}) } },
      h('span.material-symbols-outlined', { style: 'font-size:16px;' }, 'auto_awesome'),
      h('span', t('studio.ai_assistant')),
    );
    const settingsBtn = h(
      'button.btn.btn-secondary.btn-sm',
      {
        type: 'button',
        title: t('studio.settings'),
        on: {
          click: () => {
            const card = sideHost && sideHost.querySelector('.settings-card');
            if (card && typeof card.scrollIntoView === 'function') card.scrollIntoView({ behavior: 'smooth', block: 'start' });
          },
        },
      },
      h('span', { html: icon('tune', { size: 16 }) }),
      h('span', t('studio.settings')),
    );
    const printBtn = h(
      'button.btn.btn-secondary.btn-sm',
      { type: 'button', title: t('teacher.print_worksheet'), on: { click: () => openTab(`/teacher/print?activity=${encodeURIComponent(activityId)}`) } },
      h('span', { html: icon('printer', { size: 16 }) }),
      h('span', t('studio.print_pdf')),
    );
    const deployBtn = h(
      'button.btn.btn-primary.btn-sm',
      { type: 'button', on: { click: () => publishFlow() } },
      h('span', { html: icon('check_circle', { size: 16 }) }),
      h('span', t('studio.deploy')),
    );

    sub.appendChild(
      h('div.studio-subheader-inner', [
        h('div.studio-sub-left', [crumb, pills]),
        h('div.studio-sub-actions', [modeToggle, aiBtn, settingsBtn, printBtn, deployBtn]),
      ]),
    );

    // jump strip with category anchors + totals
    const counts = new Map();
    let totalPoints = 0;
    for (const item of state.doc.items) {
      const cat = itemCategory(item);
      counts.set(cat, (counts.get(cat) || 0) + 1);
      if (isScoreableType(item.type)) totalPoints += Number(item.points) || 0;
    }
    const jumpLinks = h('div.jump-links', [h('span.jump-label', t('studio.jump_types'))]);
    for (const cat of STUDIO_CATEGORIES) {
      const n = counts.get(cat.key) || 0;
      if (!n) continue;
      jumpLinks.appendChild(
        h('a', { href: `#${cat.anchor}` }, h('span.cdot', { style: `background:${cat.color};` }), `${t(cat.labelKey)} (${n})`),
      );
    }
    sub.appendChild(
      h('div.jump-strip', [
        jumpLinks,
        h('div.jump-total', { html: `${t('studio.total')}: <strong>${totalPoints} ${t('common.points')}</strong> · ${state.doc.items.length} ${state.doc.items.length === 1 ? 'Aufgabe' : 'Aufgaben'}` }),
      ]),
    );
    wrapper.appendChild(sub);
  }

  function buildStudioSubheaderRefresh() {
    const old = wrapper.querySelector('.studio-subheader');
    if (old) old.remove();
    const header = wrapper.querySelector('.studio-header');
    buildStudioSubheader();
    const sub = wrapper.querySelector('.studio-subheader');
    if (sub && header) header.after(sub);
  }

  function buildToolbar() {
    clear(toolbarHost);
    saveStatusEl = h('div.save-state');
    const backLink = h(
      'a.btn.btn-ghost.btn-sm',
      { href: '/teacher/dashboard', title: t('teacher.back_to_dashboard') },
      h('span', { html: icon('arrow-left', { size: 16 }) }),
      h('span.hide-sm', t('teacher.back_to_dashboard')),
    );
    const previewButton = h(
      'button.btn.btn-secondary.btn-sm.worksheet-preview-button',
      { type: 'button', title: t('teacher.preview_worksheet_hint') },
      h('span', { html: icon('eye', { size: 16 }) }),
      h('span', t('common.preview')),
    );
    previewButton.addEventListener('click', () => {
      // full-page preview in a new tab (assets, drag&drop, everything testable)
      window.open(`/teacher/preview?activity=${encodeURIComponent(activityId)}`, '_blank', 'noopener');
    });
    const printButton = h(
      'button.btn.btn-secondary.btn-sm',
      { type: 'button', title: t('teacher.print_worksheet') },
      h('span', { html: icon('printer', { size: 16 }) }),
      h('span', t('common.print')),
    );
    printButton.addEventListener('click', () => window.open(`/teacher/print?activity=${encodeURIComponent(activityId)}`, '_blank'));
    const saveButton = h(
      'button.btn.btn-ghost.btn-sm',
      { type: 'button', title: t('teacher.save_now') },
      h('span', { html: icon('save', { size: 16 }) }),
    );
    saveButton.addEventListener('click', async () => {
      saveDebounced.cancel();
      await requestSave();
    });
    const publishButton = h(
      'button.btn.btn-primary.btn-sm',
      { type: 'button' },
      h('span', { html: icon('play', { size: 16 }) }),
      h('span', t('common.publish')),
    );
    publishButton.addEventListener('click', async () => {
      const saved = await flushSave();
      if (state.conflict) {
        toast(t('teacher.resolve_conflict_first'), 'warning');
        return;
      }
      if (!saved) {
        toast(t('teacher.save_failed'), 'warning');
        return;
      }
      await openPublishDialog({
        activityId,
        defaultTitle: state.doc.title,
        onPublished: () => {
          state.status = 'published';
        },
      });
    });
    const statusBadge = h(
      `span.badge.${state.status === 'published' ? 'badge-success' : 'badge'}`,
      t(state.status === 'published' ? 'teacher.status_published' : 'teacher.status_draft'),
    );
    toolbarHost.append(
      h(
        'div.row.between.wrap.gap-2',
        h(
          'div.row.gap-2.wrap',
          backLink,
          h('span.strong.editor-heading', t('teacher.edit_title')),
          statusBadge,
          saveStatusEl,
        ),
        h('div.row.gap-2', previewButton, saveButton, printButton, publishButton),
      ),
    );
    updateSaveStatus();
  }

  function renderErrors() {
    if (!errorsHost) return;
    clear(errorsHost);
    if (state.conflict) {
      const reloadButton = h('button.btn.btn-sm.btn-danger', { type: 'button' }, t('teacher.reload'));
      reloadButton.addEventListener('click', () => reloadFromServer({ confirm: true }));
      errorsHost.appendChild(
        h(
          'div.card.compact.conflict-banner',
          h('div.row.between.wrap.gap-2',
            h(
              'div',
              h('p.strong.mb-1', t('teacher.conflict_title')),
              h('p.small.muted.mb-0', t('teacher.conflict_message')),
            ),
            h('div.row.gap-2', reloadButton),
          ),
        ),
      );
      return;
    }
    if (state.validationErrors.length > 0) {
      errorsHost.appendChild(
        h(
          'div.card.compact.validation-banner',
          h('p.strong.mb-1', t('teacher.validation_failed')),
          h(
            'ul.small',
            state.validationErrors.map((detail) => {
              const path = detail && detail.path ? String(detail.path) : '';
              const message = detail && detail.message ? String(detail.message) : '';
              return h('li', path ? `${path}: ${message}` : message);
            }),
          ),
        ),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Rendering: meta (title/description/template/locale)
  // -------------------------------------------------------------------------

  function buildScopeCard() {
    const settings = state.doc.settings;
    const titleId = 'activity-title';
    const titleInput = h('input.scope-title-input', {
      id: titleId,
      type: 'text',
      value: state.doc.title || '',
      placeholder: t('teacher.untitled'),
      maxlength: 200,
      on: {
        input: (event) => {
          state.doc.title = event.target.value;
          scheduleChange();
        },
      },
    });
    const descriptionInput = h('textarea.textarea', {
      rows: 2,
      value: state.doc.description || '',
      placeholder: t('teacher.description_placeholder'),
      style: 'font-size:13px;',
      on: {
        input: (event) => {
          state.doc.description = event.target.value;
          scheduleChange();
        },
      },
    });

    let totalPoints = 0;
    for (const item of state.doc.items) {
      if (isScoreableType(item.type)) totalPoints += Number(item.points) || 0;
    }

    // settings strip controls
    const flowSelect = h(
      'select',
      {
        on: {
          change: (event) => {
            settings.pagesMode = event.target.value === 'sequential' ? 'sequential' : 'free';
            scheduleChange();
            renderSettings();
            buildStudioSubheaderRefresh();
          },
        },
      },
      h('option', { value: 'free', selected: settings.pagesMode !== 'sequential' }, t('studio.flow_free')),
      h('option', { value: 'sequential', selected: settings.pagesMode === 'sequential' }, t('studio.flow_sequential')),
    );
    const minPctInput = h('input', {
      type: 'number',
      min: 0,
      max: 100,
      step: 5,
      value: String(settings.pageMinPercent ?? 80),
      disabled: settings.pagesMode !== 'sequential',
      style: 'width:56px;',
      on: {
        input: (event) => {
          const parsed = Number(event.target.value);
          settings.pageMinPercent = Number.isFinite(parsed) ? Math.min(100, Math.max(0, Math.round(parsed))) : 80;
          scheduleChange();
        },
      },
    });
    const instantSwitch = h(
      'label.strip-switch',
      h('input', {
        type: 'checkbox',
        checked: settings.instantFeedback !== false,
        on: { change: (event) => { settings.instantFeedback = event.target.checked; scheduleChange(); } },
      }),
      h('span.track'),
    );
    const splitSwitch = h(
      'label.strip-switch',
      h('input', {
        type: 'checkbox',
        checked: settings.defaultPageLayout === 'split',
        on: {
          change: (event) => {
            settings.defaultPageLayout = event.target.checked ? 'split' : 'auto';
            scheduleChange();
          },
        },
      }),
      h('span.track'),
    );
    const lrsSwitch = h(
      'label.strip-switch',
      h('input', {
        type: 'checkbox',
        checked: !!(settings.accessibility && settings.accessibility.lrs),
        on: {
          change: (event) => {
            if (!settings.accessibility) settings.accessibility = {};
            settings.accessibility.lrs = event.target.checked;
            scheduleChange();
          },
        },
      }),
      h('span.track'),
    );

    const card = h(
      'section.studio-scope.no-print',
      h(
        'div.scope-head',
        h(
          'div',
          h('div.scope-title-row', [
            h('span.scope-icon', h('span.material-symbols-outlined', { style: 'font-size:22px;' }, state.doc.template === 'quiz' ? 'quiz' : 'eco')),
            titleInput,
          ]),
          h('div.scope-desc', descriptionInput),
        ),
        h('div.scope-chips', [
          h('span.chip-points', t('studio.max_points', { n: totalPoints })),
          h('span.chip-count', t('studio.task_count', { n: state.doc.items.length })),
        ]),
      ),
      h(
        'div.settings-strip',
        h('div.strip-items', [
          h('span.strip-item', h('span.material-symbols-outlined', { style: 'font-size:16px;color:var(--text-faint);' }, 'linear_scale'), h('span', { html: `${t('studio.flow')}: <strong></strong>` }), flowSelect),
          h('span.strip-item', h('span.material-symbols-outlined', { style: 'font-size:16px;color:var(--text-faint);' }, 'verified'), h('span', { html: `${t('studio.pass_threshold')}: <strong></strong>` }), minPctInput, h('span', '%')),
          h('span.strip-item', h('span.material-symbols-outlined', { style: 'font-size:16px;color:var(--text-faint);' }, 'bolt'), h('span', { html: `${t('studio.instant_feedback')}: <strong></strong>` }), instantSwitch),
        ]),
        h('div.strip-items', [
          h('span.strip-toggle', [h('span', t('studio.split_view')), splitSwitch]),
          h('span.strip-toggle', [h('span', t('studio.lrs')), lrsSwitch]),
        ]),
      ),
    );
    mainHost.appendChild(card);
    metaHost = card;
  }

  // -------------------------------------------------------------------------
  // Rendering: palette + item list
  // -------------------------------------------------------------------------

  function buildPaletteCard() {
    const card = h(
      'section.studio-palette.palette-card.no-print',
      h(
        'div.pal-head',
        h(
          'div.pal-title',
          h('span.pal-icon', h('span.material-symbols-outlined', { style: 'font-size:20px;' }, 'add')),
          h('div', h('h3', t('studio.palette_title')), h('p.pal-hint', t('studio.palette_hint'))),
        ),
        h('span.pal-count', t('studio.palette_types', { n: state.palette.length || 19 })),
      ),
    );
    paletteHost = h('div.palette-grid');
    card.appendChild(paletteHost);
    mainHost.appendChild(card);
    renderPalette();
  }

  function renderPalette() {
    if (!paletteHost) return;
    clear(paletteHost);
    if (!state.paletteReady) {
      paletteHost.appendChild(h('div.loading-block', { role: 'status' }, h('span.spinner.spinner-sm', { 'aria-hidden': 'true' }), h('span.small', t('common.loading'))));
      return;
    }
    for (const cat of STUDIO_CATEGORIES) {
      const entries = state.palette.filter((entry) => studioCategory(entry.category || 'assessment') === cat.key);
      if (!entries.length) continue;
      const col = h('div.palette-col', { class: cat.colClass });
      col.appendChild(h('span.col-title', h('span.material-symbols-outlined', { style: 'font-size:14px;' }, { structure: 'article', assessment: 'check_circle', interactive: 'touch_app', manual: 'history_edu' }[cat.key]), t(cat.labelKey)));
      for (const entry of entries) {
        const button = h(
          'button.palette-btn.palette-button',
          { type: 'button', title: t('teacher.add_item_hint', { type: typeLabel(entry.type) }) },
          h('span.palette-emoji', { 'aria-hidden': 'true', text: typeEmoji(entry.type) }),
          h('span', typeLabel(entry.type)),
        );
        button.addEventListener('click', () => addItem(entry.type));
        col.appendChild(button);
      }
      paletteHost.appendChild(col);
    }
    if (state.palette.length === 0) paletteHost.appendChild(h('p.help', t('teacher.no_item_types')));
  }

  function addItem(type) {
    const item = createItem(type);
    item.id = newItemId();
    if (!isScoreableType(type)) item.points = 0;
    const selectedIndex = state.doc.items.findIndex((entry) => entry.id === state.selectedItemId);
    const insertAt = selectedIndex >= 0 ? selectedIndex + 1 : state.doc.items.length;
    state.doc.items.splice(insertAt, 0, item);
    state.selectedItemId = item.id;
    scheduleChange();
    renderItemList();
    renderPreview();
    const node = itemListHost && itemListHost.querySelector(`[data-item-id="${item.id}"]`);
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function selectItem(itemId) {
    if (state.selectedItemId === itemId) return;
    state.selectedItemId = itemId;
    updateSelectionClasses();
    renderPreview();
  }

  function updateSelectionClasses() {
    if (!itemListHost) return;
    itemListHost.querySelectorAll('.item-card[data-item-id]').forEach((node) => {
      const isSelected = node.dataset.itemId === state.selectedItemId;
      node.classList.toggle('is-selected', isSelected);
    });
  }

  function moveItem(index, delta) {
    const next = index + delta;
    if (next < 0 || next >= state.doc.items.length) return;
    const [item] = state.doc.items.splice(index, 1);
    state.doc.items.splice(next, 0, item);
    scheduleChange();
    renderItemList();
  }

  function duplicateItem(index) {
    const source = state.doc.items[index];
    if (!source) return;
    const copy = regenerateItemIds(deepClone(source));
    if (!copy.id) copy.id = newItemId();
    state.doc.items.splice(index + 1, 0, copy);
    state.selectedItemId = copy.id;
    scheduleChange();
    renderItemList();
    renderPreview();
  }

  function deleteItem(index) {
    const item = state.doc.items[index];
    if (!item) return;
    state.doc.items.splice(index, 1);
    if (state.selectedItemId === item.id) {
      state.selectedItemId = state.doc.items.length ? state.doc.items[Math.min(index, state.doc.items.length - 1)].id : null;
    }
    scheduleChange();
    renderItemList();
    renderPreview();
  }

  function renderItemList() {
    if (!itemListHost) return;
    clear(itemListHost);
    if (state.doc.items.length === 0) {
      itemListHost.appendChild(
        h(
          'div.empty.editor-empty',
          h('p.empty-title', t('teacher.no_items')),
          h('p.empty-hint.small.muted', t('teacher.no_items_hint')),
        ),
      );
      return;
    }
    // group items into the four palette categories (A–D) with anchor headers
    for (const cat of STUDIO_CATEGORIES) {
      const items = state.doc.items.map((item, index) => ({ item, index })).filter(({ item }) => itemCategory(item) === cat.key);
      if (!items.length) continue;
      const section = h('div.cat-section', { id: cat.anchor, style: 'display:flex;flex-direction:column;gap:24px;' });
      section.appendChild(
        h('div.cat-section-head', [
          h('span.cdot', { style: `background:${cat.color};` }),
          h('h2', `${t(cat.labelKey)} (${items.length})`),
          h('span.rule'),
        ]),
      );
      const list = h('div.cat-section-items');
      for (const { item, index } of items) list.appendChild(buildItemCard(item, index));
      section.appendChild(list);
      itemListHost.appendChild(section);
    }
    // "Add item" button at the bottom of the list → jumps to the palette
    const addBottom = h(
      'button.btn.btn-secondary.btn-block.editor-add-bottom.no-print',
      { type: 'button', on: { click: () => focusPalette() } },
      h('span', { html: icon('plus', { size: 16 }) }),
      h('span', t('teacher.add_item_bottom')),
    );
    itemListHost.appendChild(h('div.editor-add-bottom-wrap.mt-2', addBottom));
    updateSelectionClasses();
  }

  function focusPalette() {
    const card = mainHost && mainHost.querySelector('.palette-card');
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.add('palette-flash');
    setTimeout(() => card.classList.remove('palette-flash'), 1600);
  }

  // -------------------------------------------------------------------------
  // Rendering: single item card
  // -------------------------------------------------------------------------

  function buildItemCard(item, index) {
    const collapsed = state.collapsed.has(item.id);
    const card = h('article.item-card', {
      'data-item-id': item.id,
      class: [state.selectedItemId === item.id ? 'is-selected' : '', collapsed ? 'is-collapsed' : ''].filter(Boolean).join(' '),
    });
    card.addEventListener('click', () => selectItem(item.id));
    card.addEventListener('focusin', () => selectItem(item.id));

    const cat = itemCategory(item);
    const catDef = STUDIO_CATEGORIES.find((c) => c.key === cat) || STUDIO_CATEGORIES[1];
    const typeBadge = h(
      `span.item-type-pill.item-type-badge.cat-${cat}`,
      typeLabel(item.type),
    );
    const pointsBadge = h(
      `span.item-points-pill.${isScoreableType(item.type) ? '' : 'no-points'}`,
      isScoreableType(item.type) ? t('teacher.points_short', { n: item.points }) : t('teacher.no_points'),
    );
    // differentiation level G/M/E (Pro) on scoreable items
    const levelSeg = h('span.level-seg', { title: t('studio.level') });
    levelSeg.appendChild(h('span.lvl-label', 'Niveau'));
    for (const lvl of ['G', 'M', 'E']) {
      const btn = h(
        'button',
        {
          type: 'button',
          class: (item.level || 'M') === lvl ? 'is-active' : '',
          title: t(`studio.level_${lvl.toLowerCase()}`),
          on: {
            click: (event) => {
              event.stopPropagation();
              if ((item.level || 'M') === lvl) delete item.level;
              else item.level = lvl;
              scheduleChange();
              renderItemList();
            },
          },
        },
        lvl,
      );
      levelSeg.appendChild(btn);
    }

    const iconBtn = (iconName, label, onClick, { danger = false, disabled = false } = {}) => {
      const button = h(
        'button.btn.btn-icon.btn-sm.btn-ghost',
        { type: 'button', title: label, 'aria-label': label, disabled },
        h('span', { html: icon(iconName, { size: 16 }) }),
      );
      button.classList.toggle('text-danger', danger);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!disabled) onClick();
      });
      return button;
    };

    const upButton = iconBtn('chevron-up', t('teacher.move_up'), () => moveItem(index, -1), { disabled: index === 0 });
    const downButton = iconBtn('chevron-down', t('teacher.move_down'), () => moveItem(index, 1), {
      disabled: index === state.doc.items.length - 1,
    });
    const duplicateButton = iconBtn('copy', t('teacher.duplicate_item'), () => duplicateItem(index));
    const collapseButton = iconBtn(collapsed ? 'chevron-down' : 'chevron-up', t(collapsed ? 'teacher.expand' : 'teacher.collapse'), () => {
      if (state.collapsed.has(item.id)) state.collapsed.delete(item.id);
      else state.collapsed.add(item.id);
      renderItemList();
    });
    const deleteButton = iconBtn('trash', t('teacher.delete_item'), () => deleteItem(index), { danger: true });

    const header = h(
      'header.item-head',
      h('span.item-number', String(index + 1)),
      typeBadge,
      pointsBadge,
      isScoreableType(item.type) ? levelSeg : null,
      h('div.item-head-actions.ml-auto', upButton, downButton, duplicateButton, collapseButton, deleteButton),
    );

    const gutter = h('div.item-gutter', { 'aria-hidden': 'true' }, h('span.material-symbols-outlined', { style: 'font-size:18px;' }, 'drag_indicator'));

    const body = h('div.item-body');
    body.appendChild(buildItemFields(item));
    card.append(gutter, header, body);
    if (collapsed) body.hidden = true;
    return card;
  }

  function buildItemFields(item) {
    const body = h('div.item-fields');
    const stemId = `stem-${item.id}`;
    const stemInput = h('textarea.textarea', {
      id: stemId,
      rows: item.type === 'text' ? 4 : 3,
      value: item.stem || '',
      placeholder: t('teacher.stem_placeholder'),
      on: {
        input: (event) => {
          item.stem = event.target.value;
          scheduleChange();
        },
      },
    });
    const helpId = `help-${item.id}`;
    const helpInput = h('input.input', {
      id: helpId,
      type: 'text',
      value: item.help || '',
      placeholder: t('teacher.help_placeholder'),
      on: {
        input: (event) => {
          item.help = event.target.value;
          scheduleChange();
        },
      },
    });
    const pointsId = `points-${item.id}`;
    // text blocks may carry points once they contain <<gap>> markers
    const pointsDisabled = item.type === 'text' ? false : !isScoreableType(item.type);
    const pointsInput = h('input.input.input-sm', {
      id: pointsId,
      type: 'number',
      min: 0,
      step: 0.5,
      value: String(pointsDisabled ? 0 : item.points ?? 0),
      disabled: pointsDisabled,
      on: {
        input: (event) => {
          const parsed = Number(event.target.value);
          item.points = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
          scheduleChange();
          updatePointsBadges();
        },
      },
    });

    body.append(
      h('div.field', h('label.label', { for: stemId }, item.type === 'text' ? t('teacher.text_block') : t('teacher.stem')), stemInput),
      h(
        'div.grid.item-meta-grid',
        h('div.field.mb-0', h('label.label', { for: helpId }, t('teacher.help')), helpInput),
        h(
          'div.field.mb-0.field-points',
          h('label.label', { for: pointsId }, t('common.points')),
          pointsInput,
          item.type === 'text' ? h('p.help', t('teacher.text_points_hint')) : pointsDisabled ? h('p.help', t('teacher.text_no_points')) : null,
        ),
      ),
    );

    body.appendChild(buildMediaEditor(item, item.media || { type: 'none' }));

    const configHost = h('div.item-config');
    const schema = editSchemaFor(item.type);
    renderConfigForm(configHost, {
      item,
      schema,
      onChange: scheduleChange,
    });
    body.appendChild(h('div.field-label-row', h('span.label', t('teacher.type_config'))));
    body.appendChild(configHost);

    if (!hasSharedRegistry()) {
      body.appendChild(h('p.help.mt-1', t('teacher.registry_fallback_hint')));
    }

    body.appendChild(buildFeedbackEditor(item));
    if (isScoreableType(item.type)) body.appendChild(buildScaffoldsEditor(item));
    if (['long_answer', 'audio_answer', 'writing'].includes(item.type)) body.appendChild(buildKiRubricEditor(item));
    body.appendChild(buildAdvancedJson(item));
    return body;
  }

  // -------------------------------------------------------------------------
  // Scaffolds (Starthilfen) editor — optional hints with point penalty
  // -------------------------------------------------------------------------

  function buildScaffoldsEditor(item) {
    if (!Array.isArray(item.scaffolds)) item.scaffolds = [];
    const box = h('div.scaffolds-editor.mt-2');
    const head = h(
      'div.sc-head',
      h('span', { style: 'display:inline-flex;align-items:center;gap:6px;' }, h('span.material-symbols-outlined', { style: 'font-size:16px;color:#d97706;' }, 'lightbulb'), t('studio.scaffolds')),
      h(
        'button.btn.btn-sm.btn-secondary',
        {
          type: 'button',
          on: {
            click: (event) => {
              event.stopPropagation();
              item.scaffolds.push({ id: `h${Date.now().toString(36)}${item.scaffolds.length}`, text: '', penalty: 0.5 });
              scheduleChange();
              renderItemList();
            },
          },
        },
        `+ ${t('studio.scaffold_add')}`,
      ),
    );
    box.appendChild(head);
    if (!item.scaffolds.length) {
      box.appendChild(h('p.small', { style: 'margin:0;color:var(--text-faint);', text: t('studio.scaffold_empty') }));
    }
    item.scaffolds.forEach((scaffold, index) => {
      const textInput = h('input.input.input-sm', {
        type: 'text',
        value: scaffold.text || '',
        placeholder: t('studio.scaffold_text'),
        on: {
          input: (event) => {
            event.stopPropagation();
            scaffold.text = event.target.value;
            scheduleChange();
          },
        },
      });
      const penaltyInput = h('input.input.input-sm', {
        type: 'number',
        min: 0,
        max: 10,
        step: 0.5,
        value: String(scaffold.penalty ?? 0),
        title: t('studio.scaffold_penalty'),
        on: {
          input: (event) => {
            event.stopPropagation();
            const parsed = Number(event.target.value);
            scaffold.penalty = Number.isFinite(parsed) ? Math.min(10, Math.max(0, parsed)) : 0;
            scheduleChange();
          },
        },
      });
      const delBtn = h(
        'button.btn.btn-icon.btn-sm.btn-ghost.text-danger',
        {
          type: 'button',
          title: t('common.remove'),
          on: {
            click: (event) => {
              event.stopPropagation();
              item.scaffolds.splice(index, 1);
              scheduleChange();
              renderItemList();
            },
          },
        },
        h('span', { html: icon('trash', { size: 15 }) }),
      );
      box.appendChild(h('div.scaffold-row', [textInput, h('span.penalty-wrap', ['−', penaltyInput, 'Pkt.']), delBtn]));
    });
    return box;
  }

  // -------------------------------------------------------------------------
  // KI rubric / model solution (teacher-only, stored as item.ai)
  // -------------------------------------------------------------------------

  function buildKiRubricEditor(item) {
    const box = h('div.ki-rubric-box.mt-2');
    const genBtn = h(
      'button.btn.btn-sm.btn-ai',
      { type: 'button' },
      h('span.material-symbols-outlined', { style: 'font-size:15px;' }, 'auto_awesome'),
      ` ${t('studio.ki_rubric')}`,
    );
    genBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const stem = String(item.stem || (item.config && item.config.text) || '').trim();
      if (!stem) {
        toast(t('teacher.stem_placeholder'), 'warning');
        return;
      }
      genBtn.disabled = true;
      genBtn.lastChild.textContent = ` ${t('studio.ki_rubric_generating')}`;
      try {
        const res = await post('/api/llm/generate-rubric', {
          stem,
          type: item.type,
          points: Number(item.points) || 3,
          level: item.level || 'M',
        });
        item.ai = { rubric: res.rubric || [], modelSolution: res.modelSolution || '', generatedAt: res.generatedAt };
        scheduleChange();
        renderItemList();
        toast(t('studio.ki_rubric_done', { n: (res.rubric || []).length }), 'success');
      } catch (error) {
        toast(t('studio.ki_rubric_fail') + ': ' + errorMessage(error), 'error');
      } finally {
        genBtn.disabled = false;
        genBtn.lastChild.textContent = ` ${t('studio.ki_rubric')}`;
      }
    });
    const head = h('div.ki-head', h('span', { style: 'display:inline-flex;align-items:center;gap:6px;' }, h('span.material-symbols-outlined', { style: 'font-size:16px;' }, 'psychology'), t('studio.rubric')), genBtn);
    box.appendChild(head);
    const ai = item.ai && typeof item.ai === 'object' ? item.ai : null;
    if (ai && Array.isArray(ai.rubric) && ai.rubric.length) {
      box.appendChild(
        h(
          'ul',
          ai.rubric.map((entry) => h('li', `${entry.label} (${entry.points} Pkt.) — ${entry.desc}`)),
        ),
      );
    }
    if (ai && ai.modelSolution) {
      box.appendChild(h('div', h('strong.small', t('studio.model_solution')), h('div.model-solution', ai.modelSolution)));
    }
    return box;
  }

  function updatePointsBadges() {
    if (!itemListHost) return;
    const items = state.doc.items;
    itemListHost.querySelectorAll('.item-card').forEach((node) => {
      const badge = node.querySelector('.item-points-pill');
      const item = items.find((entry) => entry.id === node.dataset.itemId);
      if (badge && item) {
        badge.textContent = isScoreableType(item.type) ? t('teacher.points_short', { n: item.points }) : t('teacher.no_points');
      }
    });
  }

  // -------------------------------------------------------------------------
  // Media editor
  // -------------------------------------------------------------------------

  function buildMediaEditor(item, media) {
    const host = h('div.media-editor');

    /** Dropdown of already-uploaded assets (server-side library) for picking. */
    function librarySelect(kind, currentAssetId, onPick) {
      const select = h('select.select.select-sm.media-library-select', {
        'aria-label': t('teacher.asset_library'),
        title: t('teacher.asset_library'),
      });
      select.appendChild(h('option', { value: '' }, t('teacher.asset_library_pick')));
      libraryAssets(kind).then((assets) => {
        for (const asset of assets) {
          const iconChar = String(asset.mime || '').startsWith('audio/') ? '🔊' : '🖼';
          select.appendChild(
            h('option', { value: asset.id, selected: asset.id === currentAssetId },
              `${iconChar} ${asset.filename || asset.id} (${formatBytes(Number(asset.size) || 0)})`),
          );
        }
      });
      select.addEventListener('change', () => {
        const id = select.value;
        if (id) onPick(id);
        select.value = '';
      });
      return select;
    }

    /** "Generate audio with AI voice" — speaks the item's text via Mistral TTS. */
    function ttsButton(speed = 'normal') {
      const slow = speed === 'slow';
      const label = slow ? t('teacher.tts_slow_generate') : t('teacher.tts_generate');
      const btn = h('button.btn.btn-sm.btn-secondary.tts-generate', { type: 'button' }, (slow ? '🐢 ' : '🎙️ ') + label);
      btn.addEventListener('click', async () => {
        const text = item.type === 'text' && item.config && item.config.text
          ? String(item.config.text)
          : String(item.stem || '');
        if (!text.trim()) {
          toast(t('teacher.tts_no_text'), 'error');
          return;
        }
        btn.disabled = true;
        btn.textContent = (slow ? '🐢 ' : '🎙️ ') + t('teacher.tts_generating');
        try {
          const res = await post('/api/llm/tts', { text, speed });
          if (res && res.asset) {
            rememberAssetUrl(res.asset);
            if (slow) {
              const current = item.media && typeof item.media === 'object' ? item.media : { type: 'audio', assetId: res.asset.id };
              setMedia({ ...current, type: 'audio', slowAssetId: res.asset.id });
            } else {
              setMedia({ type: 'audio', assetId: res.asset.id });
            }
            toast(slow && res.speedApplied === false ? t('teacher.tts_slow_unavailable') : t('teacher.tts_done'), slow && res.speedApplied === false ? 'warning' : 'success');
          }
        } catch (error) {
          toast(errorMessage(error), 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = (slow ? '🐢 ' : '🎙️ ') + label;
        }
      });
      return btn;
    }

    function paint() {
      clear(host);
      const current = item.media || { type: 'none' };
      host.appendChild(h('span.label', t('teacher.media')));
      if (current.type === 'image' && current.assetId) {
        host.appendChild(
          h(
            'div.media-preview',
            h('img.media-thumb', { src: assetUrl(current.assetId), alt: current.alt || '' }),
            h(
              'div.media-meta',
              h(
                'div.field.mb-2',
                h('label.label', t('teacher.image_alt')),
                (() => {
                  const altId = `alt-${item.id}`;
                  const alt = h('input.input', {
                    id: altId,
                    type: 'text',
                    value: current.alt || '',
                    on: {
                      input: (event) => {
                        item.media = { ...current, alt: event.target.value };
                        scheduleChange();
                      },
                    },
                  });
                  return alt;
                })(),
              ),
              h(
                'div.row.gap-2.wrap',
                h('button.btn.btn-sm.btn-secondary', { type: 'button', on: { click: () => imageInput.click() } }, t('teacher.replace_image')),
                librarySelect('image', current.assetId, (id) => setMedia({ type: 'image', assetId: id, alt: current.alt || item.stem || '' })),
                h('button.btn.btn-sm.btn-ghost', { type: 'button', on: { click: () => setMedia({ type: 'none' }) } }, t('common.remove')),
              ),
            ),
          ),
        );
      } else if (current.type === 'audio' && current.assetId) {
        const audio = h('audio', { controls: true, src: assetUrl(current.assetId) });
        const slowNote = current.slowAssetId
          ? h('div.small.muted.mt-1', '🐢 ' + t('teacher.tts_slow_attached'))
          : null;
        host.appendChild(
          h(
            'div.media-preview.media-preview-audio',
            audio,
            slowNote,
            h(
              'div.row.gap-2.wrap',
              h('button.btn.btn-sm.btn-secondary', { type: 'button', on: { click: () => audioInput.click() } }, t('teacher.replace_audio')),
              librarySelect('audio', current.assetId, (id) => setMedia({ ...current, type: 'audio', assetId: id })),
              ttsButton('normal'),
              ttsButton('slow'),
              current.slowAssetId
                ? h('button.btn.btn-sm.btn-ghost', { type: 'button', on: { click: () => setMedia({ ...current, slowAssetId: undefined }) } }, t('teacher.tts_slow_remove'))
                : null,
              h('button.btn.btn-sm.btn-ghost', { type: 'button', on: { click: () => setMedia({ type: 'none' }) } }, t('common.remove')),
            ),
          ),
        );
      } else if (current.type === 'video' && current.url) {
        const videoId = `video-${item.id}`;
        const input = h('input.input', {
          id: videoId,
          type: 'url',
          value: current.url,
          on: {
            input: (event) => {
              const url = event.target.value.trim();
              item.media = url ? { type: 'video', url } : { type: 'none' };
              scheduleChange();
            },
          },
        });
        host.appendChild(
          h(
            'div.media-preview',
            h('div.field.mb-2', h('label.label', { for: videoId }, t('teacher.video_url')), input),
            h('button.btn.btn-sm.btn-ghost', { type: 'button', on: { click: () => setMedia({ type: 'none' }) } }, t('common.remove')),
          ),
        );
      } else {
        host.appendChild(
          h(
            'div.row.wrap.gap-2.media-actions',
            h('button.btn.btn-sm.btn-secondary', { type: 'button', on: { click: () => imageInput.click() } }, t('teacher.upload_image')),
            h('button.btn.btn-sm.btn-secondary', { type: 'button', on: { click: () => audioInput.click() } }, t('teacher.upload_audio')),
            ttsButton(),
            librarySelect(null, '', (id) => {
              fetchAssetLibrary().then((assets) => {
                const asset = assets.find((a) => a.id === id);
                const isAudio = String((asset && asset.mime) || '').startsWith('audio/');
                if (isAudio) setMedia({ type: 'audio', assetId: id });
                else setMedia({ type: 'image', assetId: id, alt: item.stem || '' });
              });
            }),
            h(
              'button.btn.btn-sm.btn-ghost',
              {
                type: 'button',
                on: {
                  click: () => {
                    item.media = { type: 'video', url: '' };
                    paint();
                    scheduleChange();
                  },
                },
              },
              t('teacher.add_video'),
            ),
          ),
        );
        host.appendChild(h('p.help', t('teacher.media_hint')));
      }
      host.appendChild(imageInput);
      host.appendChild(audioInput);
    }

    function setMedia(mediaObject) {
      item.media = mediaObject;
      paint();
      scheduleChange();
    }

    const imageInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', class: 'sr-only' });
    imageInput.addEventListener('change', async () => {
      const file = imageInput.files && imageInput.files[0];
      imageInput.value = '';
      if (!file) return;
      await uploadMedia(file, 'image');
    });
    const audioInput = h('input', { type: 'file', accept: 'audio/mpeg,audio/mp4,audio/ogg,audio/wav,audio/webm', class: 'sr-only' });
    audioInput.addEventListener('change', async () => {
      const file = audioInput.files && audioInput.files[0];
      audioInput.value = '';
      if (!file) return;
      await uploadMedia(file, 'audio');
    });

    async function uploadMedia(file, kind) {
      host.classList.add('is-uploading');
      try {
        const result = await uploadAsset(file);
        if (result && result.asset) {
          rememberAssetUrl(result.asset);
          if (kind === 'image') item.media = { type: 'image', assetId: result.asset.id, alt: item.stem || '' };
          else item.media = { type: 'audio', assetId: result.asset.id };
          paint();
          scheduleChange();
          toast(t('teacher.media_uploaded'), 'success');
        }
      } catch (error) {
        toast(errorMessage(error), 'error');
      } finally {
        host.classList.remove('is-uploading');
      }
    }

    paint();
    return host;
  }

  // -------------------------------------------------------------------------
  // Feedback + advanced JSON
  // -------------------------------------------------------------------------

  function buildFeedbackEditor(item) {
    const details = h('details.item-extra', h('summary.small', t('teacher.feedback_optional')));
    if (!item.feedback || typeof item.feedback !== 'object') item.feedback = { correct: '', incorrect: '' };
    const correct = h('input.input', {
      type: 'text',
      value: item.feedback.correct || '',
      placeholder: t('teacher.feedback_correct_placeholder'),
      on: {
        input: (event) => {
          item.feedback.correct = event.target.value;
          scheduleChange();
        },
      },
    });
    const incorrect = h('input.input', {
      type: 'text',
      value: item.feedback.incorrect || '',
      placeholder: t('teacher.feedback_incorrect_placeholder'),
      on: {
        input: (event) => {
          item.feedback.incorrect = event.target.value;
          scheduleChange();
        },
      },
    });
    details.append(
      h('div.field.field-sm', h('label.label', t('teacher.feedback_correct')), correct),
      h('div.field.field-sm', h('label.label', t('teacher.feedback_incorrect')), incorrect),
    );
    return details;
  }

  function buildAdvancedJson(item) {
    const details = h('details.item-extra', h('summary.small', t('teacher.advanced_json')));
    const textarea = h('textarea.textarea.textarea-code', { rows: 6, spellcheck: 'false' });
    textarea.value = JSON.stringify(item.config, null, 2);
    const errorBox = h('p.error-text', { hidden: true });
    const applyButton = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, t('teacher.apply_json'));
    applyButton.addEventListener('click', (event) => {
      event.stopPropagation();
      let parsed;
      try {
        parsed = JSON.parse(textarea.value);
      } catch {
        errorBox.textContent = t('teacher.invalid_json');
        errorBox.hidden = false;
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errorBox.textContent = t('teacher.json_must_be_object');
        errorBox.hidden = false;
        return;
      }
      item.config = parsed;
      errorBox.hidden = true;
      scheduleChange();
      renderItemList();
      renderPreview();
      toast(t('teacher.json_applied'), 'success');
    });
    details.append(
      h('p.help', t('teacher.advanced_json_help')),
      textarea,
      h('div.row.gap-2.mt-2', applyButton),
      errorBox,
    );
    return details;
  }

  // -------------------------------------------------------------------------
  // Rendering: side panel (preview + settings)
  // -------------------------------------------------------------------------

  function buildSide() {
    clear(sideHost);
    const previewCard = h('div.card.compact.preview-card');
    previewCard.appendChild(
      h(
        'div.card-header',
        h('div', h('h2.card-title', t('common.preview')), h('p.card-subtitle', t('teacher.preview_hint'))),
      ),
    );
    previewInfoHost = h('div.preview-info');
    previewCard.appendChild(previewInfoHost);
    previewHost = h('div.preview-mount');
    previewCard.appendChild(previewHost);
    sideHost.appendChild(previewCard);

    const settingsCard = h('div.card.compact.settings-card');
    settingsCard.appendChild(h('div.card-header', h('div', h('h2.card-title', t('common.settings')))));
    settingsHost = h('div.settings-body');
    settingsCard.appendChild(settingsHost);
    sideHost.appendChild(settingsCard);

    const pagesCard = h('div.card.compact.settings-card');
    pagesCard.appendChild(h('div.card-header', h('div', h('h2.card-title', t('teacher.pages_title')))));
    pagesHost = h('div.settings-body');
    pagesCard.appendChild(pagesHost);
    sideHost.appendChild(pagesCard);
    renderSettings();
    renderPages();
    renderPreview();
  }

  /** Pages panel: manual grouping of items into sequential pages. */
  function renderPages() {
    if (!pagesHost) return;
    clear(pagesHost);
    const doc = state.doc;
    if (!Array.isArray(doc.pages)) doc.pages = null;
    const pages = doc.pages;

    if (!pages) {
      const enableBtn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, t('teacher.pages_enable'));
      enableBtn.addEventListener('click', () => {
        doc.pages = [{ id: `pg${Date.now().toString(36)}`, title: t('teacher.page_default_title'), itemIds: doc.items.map((item) => item.id) }];
        renderPages();
        scheduleChange();
      });
      pagesHost.appendChild(h('p.small.muted.mb-2', t('teacher.pages_disabled_hint')));
      pagesHost.appendChild(enableBtn);
      return;
    }

    // Page list: title + delete
    for (const page of pages) {
      const titleInput = h('input.input.input-sm', {
        type: 'text',
        maxlength: 200,
        value: page.title || '',
        placeholder: t('teacher.page_title_placeholder'),
        on: {
          input: (event) => {
            page.title = event.target.value;
            scheduleChange();
          },
        },
      });
      const delBtn = h('button.btn.btn-sm.btn-ghost', { type: 'button', title: t('teacher.page_delete') }, h('span', { html: icon('trash', { size: 15 }) }));
      delBtn.addEventListener('click', () => {
        const index = pages.indexOf(page);
        if (index >= 0) pages.splice(index, 1);
        if (pages.length === 0) doc.pages = null;
        renderPages();
        scheduleChange();
      });
      const layoutSelect = h(
        'select.select.select-sm',
        {
          title: t('teacher.page_layout_help'),
          on: {
            change: (event) => {
              page.layout = event.target.value;
              scheduleChange();
            },
          },
        },
        h('option', { value: 'auto', selected: !page.layout || page.layout === 'auto' }, t('teacher.page_layout_auto')),
        h('option', { value: 'single', selected: page.layout === 'single' }, t('teacher.page_layout_single')),
        h('option', { value: 'split', selected: page.layout === 'split' }, t('teacher.page_layout_split')),
      );
      pagesHost.appendChild(
        h('div.row.gap-2.items-center.mb-2', [
          h('span.badge.badge-primary', { text: `${t('teacher.page_label')} ${pages.indexOf(page) + 1}` }),
          h('div.grow', titleInput),
          layoutSelect,
          delBtn,
        ]),
      );
    }
    const addBtn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon('plus', { size: 15 }) }), ` ${t('teacher.page_add')}`);
    addBtn.addEventListener('click', () => {
      pages.push({ id: `pg${Date.now().toString(36)}${pages.length}`, title: t('teacher.page_default_title'), itemIds: [] });
      renderPages();
      scheduleChange();
    });
    pagesHost.appendChild(h('div.mb-2', addBtn));

    // Item → page assignment (one select per item)
    pagesHost.appendChild(h('p.label.mb-1', t('teacher.pages_assign')));
    const inPage = new Map();
    for (const page of pages) {
      for (const itemId of page.itemIds) inPage.set(itemId, page.id);
    }
    for (const item of doc.items) {
      const label = `${doc.items.indexOf(item) + 1}. ${itemTypeLabelForEditor(item)}`;
      const select = h(
        'select.select.select-sm',
        {
          on: {
            change: (event) => {
              const pageId = event.target.value || null;
              for (const page of pages) {
                page.itemIds = page.itemIds.filter((id) => id !== item.id);
              }
              if (pageId) {
                const page = pages.find((entry) => entry.id === pageId);
                if (page) page.itemIds.push(item.id);
              }
              scheduleChange();
            },
          },
        },
        h('option', { value: '', selected: !inPage.has(item.id) }, t('teacher.page_none')),
        ...pages.map((page) => h('option', { value: page.id, selected: inPage.get(item.id) === page.id }, `${t('teacher.page_label')} ${pages.indexOf(page) + 1}${page.title ? `: ${page.title}` : ''}`)),
      );
      pagesHost.appendChild(h('div.row.gap-2.items-center.mb-1', [h('span.small.grow', { text: label, title: String(item.stem || '').slice(0, 120) }), select]));
    }
    pagesHost.appendChild(h('p.help', t('teacher.pages_cover_hint')));
  }

  function itemTypeLabelForEditor(item) {
    const stem = String(item.stem || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    return `${item.type}${stem ? ` — ${stem}` : ''}`;
  }

  function renderSettings() {
    if (!settingsHost) return;
    clear(settingsHost);
    const settings = state.doc.settings;
    if (!settings.accessibility) settings.accessibility = defaultSettings().accessibility;

    // template + locale (moved here from the old meta card)
    const templateSelect = h(
      'select.select',
      {
        on: {
          change: (event) => {
            state.doc.template = event.target.value;
            scheduleChange();
            buildStudioSubheaderRefresh();
          },
        },
      },
      h('option', { value: 'worksheet', selected: state.doc.template === 'worksheet' }, t('teacher.template_worksheet')),
      h('option', { value: 'quiz', selected: state.doc.template === 'quiz' }, t('teacher.template_quiz')),
    );
    const localeSelect = h(
      'select.select',
      {
        on: {
          change: (event) => {
            state.doc.locale = event.target.value;
            scheduleChange();
          },
        },
      },
      h('option', { value: 'de', selected: state.doc.locale === 'de' }, t('teacher.locale_de')),
      h('option', { value: 'en', selected: state.doc.locale === 'en' }, t('teacher.locale_en')),
    );
    settingsHost.appendChild(
      h(
        'div.grid.grid-2.mb-2',
        h('div.field.mb-0', h('label.label', t('teacher.template')), templateSelect),
        h('div.field.mb-0', h('label.label', t('teacher.activity_locale')), localeSelect),
      ),
    );

    const switchRow = (key, de, en, helpKey) => {
      const label = getLocale() === 'en' ? en : de;
      const input = h('input', {
        type: 'checkbox',
        checked: Boolean(settings[key]),
        on: {
          change: (event) => {
            settings[key] = event.target.checked;
            scheduleChange();
            if (key === 'showAnswers' || key === 'allowReview') renderPreview();
          },
        },
      });
      return h(
        'label.switch.setting-row',
        input,
        h('span.track', { 'aria-hidden': 'true' }),
        h('span.setting-text', h('span.small', label), helpKey ? h('span.tiny.muted.setting-help', helpKey) : null),
      );
    };

    settingsHost.appendChild(
      h(
        'div.settings-group',
        switchRow('instantFeedback', 'Sofortiges Feedback', 'Instant feedback', t('teacher.setting_instant_feedback_help')),
        switchRow('shuffleItems', 'Aufgaben mischen', 'Shuffle items'),
        switchRow('showResults', 'Ergebnis nach Abgabe zeigen', 'Show results after submit'),
        switchRow('allowReview', 'Erneut ansehen erlauben', 'Allow review after submit'),
        switchRow('showAnswers', 'Lösungen zeigen', 'Show answers', t('teacher.setting_show_answers_help')),
        switchRow('warnUnanswered', 'Bei offenen Fragen warnen', 'Warn about unanswered questions'),
        switchRow('requireName', 'Namen verlangen', 'Require name'),
        switchRow('practice', 'Übungsmodus (nicht gewertet)', 'Practice mode (not graded)', t('teacher.setting_practice_help')),
        switchRow('nameRejoin', 'Erneut mit gleichem Namen fortsetzen', 'Resume when joining again with the same name', t('teacher.setting_name_rejoin_help')),
      ),
    );

    // Pages (sequential worksheet sections) -----------------------------------
    const pagesModeSwitch = h('input', {
      type: 'checkbox',
      checked: settings.pagesMode === 'sequential',
      on: {
        change: (event) => {
          settings.pagesMode = event.target.checked ? 'sequential' : 'free';
          renderSettings();
          scheduleChange();
        },
      },
    });
    const minPctId = 'page-min-percent';
    const minPctInput = h('input.input.input-sm', {
      id: minPctId,
      type: 'number',
      min: 0,
      max: 100,
      step: 5,
      value: String(settings.pageMinPercent === undefined || settings.pageMinPercent === null ? 80 : settings.pageMinPercent),
      disabled: settings.pagesMode !== 'sequential',
      on: {
        input: (event) => {
          const parsed = Number(event.target.value);
          settings.pageMinPercent = Number.isFinite(parsed) ? Math.min(100, Math.max(0, Math.round(parsed))) : 80;
          scheduleChange();
        },
      },
    });
    settingsHost.appendChild(
      h(
        'div.settings-group',
        h(
          'label.switch.setting-row',
          pagesModeSwitch,
          h('span.track', { 'aria-hidden': 'true' }),
          h('span.setting-text', h('span.small', t('teacher.pages_mode')), h('span.tiny.muted.setting-help', t('teacher.pages_mode_help'))),
        ),
        h(
          'div.field.field-sm.mb-0',
          h('label.label', { for: minPctId }, t('teacher.page_min_percent')),
          minPctInput,
          h('p.help', t('teacher.page_min_percent_help')),
        ),
      ),
    );

    const timeLimitSwitch = h('input', {
      type: 'checkbox',
      checked: settings.timeLimitMinutes !== null && settings.timeLimitMinutes !== undefined,
      on: {
        change: (event) => {
          settings.timeLimitMinutes = event.target.checked ? 30 : null;
          renderSettings();
          scheduleChange();
        },
      },
    });
    const limitId = 'time-limit-minutes';
    const timeInput = h('input.input.input-sm', {
      id: limitId,
      type: 'number',
      min: 1,
      max: 600,
      step: 1,
      value: settings.timeLimitMinutes === null || settings.timeLimitMinutes === undefined ? '' : String(settings.timeLimitMinutes),
      disabled: settings.timeLimitMinutes === null || settings.timeLimitMinutes === undefined,
      on: {
        input: (event) => {
          const parsed = Number(event.target.value);
          settings.timeLimitMinutes = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
          scheduleChange();
        },
      },
    });
    settingsHost.appendChild(
      h(
        'div.settings-group',
        h(
          'label.switch.setting-row',
          timeLimitSwitch,
          h('span.track', { 'aria-hidden': 'true' }),
          h('span.setting-text', h('span.small', t('teacher.time_limit'))),
        ),
        h(
          'div.field.field-sm.mb-0',
          h('label.label', { for: limitId }, t('teacher.time_limit_minutes')),
          timeInput,
          h('p.help', t('teacher.time_limit_help')),
        ),
      ),
    );

    settingsHost.appendChild(
      h(
        'div.settings-group',
        h('p.label.mb-1', t('teacher.accessibility')),
        [
          ['tts', 'Vorlesen erlauben', 'Allow text-to-speech'],
          ['starQuestions', 'Fragen markieren erlauben', 'Allow starring questions'],
          ['fontScale', 'Schriftgröße anpassen erlauben', 'Allow font scaling'],
          ['lrs', 'LRS-Silben im Text (Lesen)', 'LRS syllable markers in text (reading)'],
        ].map(([key, de, en]) => {
          const input = h('input', {
            type: 'checkbox',
            checked: settings.accessibility[key] !== false,
            on: {
              change: (event) => {
                settings.accessibility[key] = event.target.checked;
                scheduleChange();
              },
            },
          });
          return h(
            'label.switch.setting-row',
            input,
            h('span.track', { 'aria-hidden': 'true' }),
            h('span.setting-text', h('span.small', getLocale() === 'en' ? en : de)),
          );
        }),
      ),
    );
  }

  function selectedItem() {
    return state.doc.items.find((item) => item.id === state.selectedItemId) || null;
  }

  // Full-worksheet preview lives in its own tab: /teacher/preview?activity=<id>
  // (see preview.html / preview-page.js) — opened via the toolbar button.

  async function renderPreview() {
    if (!previewHost || disposed) return;
    const token = ++previewToken;
    if (previewInstance && typeof previewInstance.destroy === 'function') {
      try {
        previewInstance.destroy();
      } catch {
        /* ignore */
      }
    }
    previewInstance = null;
    clear(previewHost);
    clear(previewInfoHost);
    const item = selectedItem();
    if (!item) {
      previewInfoHost.appendChild(h('p.small.muted', t('teacher.preview_no_selection')));
      return;
    }
    const pointsText = isScoreableType(item.type) ? t('teacher.points_short', { n: item.points }) : t('teacher.no_points');
    previewInfoHost.append(
      h('div.row.wrap.gap-2', h('span.badge.badge-primary', typeLabel(item.type)), h('span.small.muted', pointsText)),
    );
    const previewItem = deepClone(item);
    previewHost.appendChild(h('div.preview-loading.small.muted', t('common.loading')));
    const instance = await mountItemSafe(previewHost, {
      item: previewItem,
      mode: 'preview',
      locale: state.doc.locale || getLocale(),
      seed: 1234,
      showAnswers: true,
      disabled: false,
    });
    if (disposed || token !== previewToken) {
      if (instance && typeof instance.destroy === 'function') {
        try {
          instance.destroy();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    previewInstance = instance;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  function onBeforeUnload(event) {
    if (state.dirty || state.saveState === 'saving') {
      event.preventDefault();
      event.returnValue = '';
    }
  }
  window.addEventListener('beforeunload', onBeforeUnload);

  // Ctrl+V with an image on the clipboard: when a text field is focused, the
  // field's own paste handler inserts it as markdown; anywhere else in the
  // editor we create a new "Kästchen im Bild" (image_boxes) item with the
  // pasted picture so the teacher can draw the boxes right away.
  const onPasteImage = async (event) => {
    if (disposed) return;
    const target = event.target;
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
    const files = event.clipboardData && event.clipboardData.files;
    const image = files && Array.from(files).find((file) => file.type && file.type.startsWith('image/'));
    if (!image) return;
    event.preventDefault();
    try {
      const result = await uploadAsset(image);
      if (result && result.asset) {
        rememberAssetUrl(result.asset);
        const item = createItem('image_boxes');
        item.id = newItemId();
        item.points = 2;
        item.stem = t('teacher.ib_default_stem');
        item.config.image = { assetId: result.asset.id, alt: result.asset.filename || '' };
        const selectedIndex = state.doc.items.findIndex((entry) => entry.id === state.selectedItemId);
        const insertAt = selectedIndex >= 0 ? selectedIndex + 1 : state.doc.items.length;
        state.doc.items.splice(insertAt, 0, item);
        state.selectedItemId = item.id;
        scheduleChange();
        renderItemList();
        renderPreview();
        const node = itemListHost && itemListHost.querySelector(`[data-item-id="${item.id}"]`);
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        toast(t('teacher.image_pasted'), 'success');
      }
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  };
  document.addEventListener('paste', onPasteImage);

  renderAll();
  await Promise.all([loadActivity(), loadPaletteData()]);

  return () => {
    disposed = true;
    saveDebounced.cancel();
    previewDebounced.cancel();
    if (previewInstance && typeof previewInstance.destroy === 'function') {
      try {
        previewInstance.destroy();
      } catch {
        /* ignore */
      }
    }
    window.removeEventListener('beforeunload', onBeforeUnload);
    document.removeEventListener('paste', onPasteImage);
    if (state.dirty) {
      saveDebounced.cancel();
      requestSave();
    }
  };
}
