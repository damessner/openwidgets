// Teacher area "Texte": list of writing tasks (activities containing a
// `writing` item), create from a built-in template, open editor, publish,
// and jump to the monitor of a published assignment.
import { get, post, put, del, uploadAsset, errorMessage } from '/lib/api.js';
import { h, clear, toast, confirmDialog, emptyState, modal } from '/lib/dom.js';
import { t, getLocale, formatDateTime } from '/lib/i18n.js';
import { icon } from '/lib/icons.js';
import { navigate, statusBadge } from '../lib/core.js';
import { openPublishDialog } from '../lib/dialogs.js';
import { WRITING_TEMPLATES } from '/shared/writing-templates.js';

export async function mount(root, ctx) {
  ctx.setTitle(t('teacher.writing_title'));
  const wrapper = h('div.writing-view');
  clear(root);
  root.appendChild(wrapper);

  let disposed = false;
  let activities = [];
  let assignments = [];
  let loading = true;
  let loadError = null;

  ctx.onLocaleChange(() => {
    if (!disposed) render();
  });

  async function load() {
    loading = true;
    loadError = null;
    render();
    try {
      const [actData, asgData] = await Promise.all([
        get('/api/activities', { signal: ctx.signal }),
        get('/api/assignments', { signal: ctx.signal }),
      ]);
      if (disposed) return;
      const all = Array.isArray(actData && actData.activities) ? actData.activities : [];
      activities = all.filter((activity) => {
        const items = activity.definition && Array.isArray(activity.definition.items) ? activity.definition.items : [];
        return items.some((item) => item && item.type === 'writing');
      });
      assignments = Array.isArray(asgData && asgData.assignments) ? asgData.assignments : [];
      loading = false;
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (disposed) return;
      loadError = error;
      loading = false;
    }
    render();
  }

  function assignmentsFor(activityId) {
    return assignments.filter((assignment) => assignment.activityId === activityId);
  }

  function openTemplateDialog() {
    const locale = getLocale() === 'en' ? 'en' : 'de';
    const cards = WRITING_TEMPLATES.map((tpl) => {
      const button = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, t('teacher.writing_use_template'));
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const definition = tpl.build({ title: tpl.label[locale] || tpl.label.de, locale });
          const created = await post('/api/activities', {
            title: definition.title,
            template: definition.template,
            locale: definition.locale,
          });
          const activity = created && created.activity;
          if (!activity || !activity.id) throw new Error('activity not created');
          // POST creates an empty draft — the template definition goes in via PUT.
          await put(`/api/activities/${encodeURIComponent(activity.id)}`, {
            title: definition.title,
            description: definition.description || '',
            template: definition.template,
            locale: definition.locale,
            definition,
            revision: activity.revision,
          });
          toast(t('teacher.writing_created'), 'success');
          // "Create assignment": publish immediately so the teacher gets the code/join link;
          // on cancel, open the editor to adjust the draft first.
          const assignment = await openPublishDialog({
            activityId: activity.id,
            defaultTitle: definition.title,
            onPublished: () => load(),
          });
          if (assignment) await load();
          else navigate(`/teacher/edit?id=${encodeURIComponent(activity.id)}`);
        } catch (error) {
          toast(errorMessage(error), 'error');
          button.disabled = false;
        }
      });
      return h('div.card.compact.writing-template-card',
        h('h3.card-title', tpl.label[locale] || tpl.label.de),
        h('p.small.muted.mb-1', tpl.subject[locale] || tpl.subject.de),
        button,
      );
    });
    const body = h('div.writing-template-grid', cards);
    modal({ title: t('teacher.writing_new_from_template'), body, actions: [] });
  }

  /** Open the writing monitor of the newest published writing assignment. */
  function openLatestMonitor() {
    const writingActivityIds = new Set(activities.map((activity) => activity.id));
    const candidates = assignments.filter((assignment) => writingActivityIds.has(assignment.activityId));
    if (!candidates.length) return false;
    const openOnes = candidates.filter((assignment) => assignment.status === 'open');
    const pool = openOnes.length ? openOnes : candidates;
    const pick = pool.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
    navigate(`/teacher/writing-monitor?id=${encodeURIComponent(pick.id)}`);
    return true;
  }

  /**
   * "Grade texts" dialog: name the assignment, paste the 4.0 grading rubric,
   * upload photos of the handwritten texts. The server creates + publishes the
   * assignment, OCRs each photo (verbatim text + handwritten name), assigns the
   * transcript to the matching pupil and runs the KI feedback with the rubric.
   */
  function openGradeDialog() {
    const locale = getLocale() === 'en' ? 'en' : 'de';
    const today = new Date().toLocaleDateString(locale === 'en' ? 'en-GB' : 'de-DE');
    const titleInput = h('input.input', {
      type: 'text',
      value: `${t('teacher.writing_grade_default_title')} ${today}`,
      maxlength: 200,
    });
    const guideArea = h('textarea.textarea', {
      rows: 7,
      spellcheck: 'true',
      placeholder: t('teacher.writing_grade_rubric_placeholder'),
    });
    const fillBtn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, t('teacher.writing_grade_rubric_fill'));
    fillBtn.addEventListener('click', () => {
      guideArea.value = t('teacher.writing_grade_scale_template');
      guideArea.focus();
    });
    const fileInput = h('input.input', { type: 'file', accept: 'image/*', multiple: true });
    const status = h('p.help', { text: t('teacher.writing_grade_name_hint') });
    const errorBox = h('p.error-text', { hidden: true });
    const cancelBtn = h('button.btn.btn-secondary', { type: 'button' }, t('common.cancel'));
    const submitBtn = h('button.btn.btn-primary', { type: 'submit' }, t('teacher.writing_grade_submit'));
    const form = h(
      'form',
      h('div.field', h('label.label', t('teacher.writing_grade_title_label')), titleInput),
      h(
        'div.field',
        h('label.label', t('teacher.writing_grade_rubric_label')),
        guideArea,
        h('div.row.gap-2.mt-1', fillBtn),
        h('p.help', t('teacher.writing_grade_rubric_hint')),
      ),
      h('div.field', h('label.label', t('teacher.writing_grade_files_label')), fileInput, h('p.help', t('teacher.writing_grade_name_hint'))),
      status,
      errorBox,
      h('div.row.end.gap-2.mt-2', cancelBtn, submitBtn),
    );
    const dialog = modal({ title: t('teacher.writing_grade_dialog_title'), body: form, actions: [] });
    cancelBtn.addEventListener('click', () => dialog.close());

    // secondary action: jump to the latest published writing monitor instead
    const writingActivityIds = new Set(activities.map((activity) => activity.id));
    if (assignments.some((assignment) => writingActivityIds.has(assignment.activityId))) {
      const latestBtn = h('button.btn.btn-sm.btn-ghost', { type: 'button' }, t('teacher.writing_grade_open_latest'));
      latestBtn.addEventListener('click', () => {
        dialog.close();
        openLatestMonitor();
      });
      form.insertBefore(latestBtn, form.firstChild);
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const files = Array.from(fileInput.files || []);
      if (!files.length) {
        errorBox.textContent = t('teacher.writing_grade_no_files');
        errorBox.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      errorBox.hidden = true;
      try {
        status.textContent = t('teacher.writing_grade_uploading', { n: files.length });
        const assetIds = [];
        for (const file of files) {
          const up = await uploadAsset(file);
          if (up && up.asset && up.asset.id) assetIds.push(up.asset.id);
        }
        if (!assetIds.length) throw new Error('upload_failed');
        status.textContent = t('teacher.writing_grade_running', { n: assetIds.length });
        const data = await post('/api/writing/grade-upload', {
          title: titleInput.value.trim() || undefined,
          gradingGuide: guideArea.value,
          assetIds,
          locale,
        });
        dialog.close();
        toast(
          t('teacher.writing_grade_done', { matched: data.matched, total: assetIds.length, unmatched: data.unmatched }),
          data.unmatched ? 'warning' : 'success',
        );
        await load();
        if (data.assignmentId) navigate(`/teacher/writing-monitor?id=${encodeURIComponent(data.assignmentId)}`);
      } catch (error) {
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        errorBox.textContent = errorMessage(error);
        errorBox.hidden = false;
        status.textContent = t('teacher.writing_grade_name_hint');
      }
    });
  }

  /** "Grade texts" box opens the upload dialog (works without an existing assignment). */
  function gradeTexts() {
    openGradeDialog();
  }

  /** Two big action boxes: create assignment / grade texts. */
  function renderActionCards() {
    return h(
      'div.grid.grid-2.mb-4.writing-actions',
      h(
        'div.card.compact',
        h(
          'div.row.gap-2',
          { style: 'align-items: flex-start' },
          h('span.icon-tile.icon-tile-info', { html: icon('plus', { size: 22 }) }),
          h(
            'div',
            h('h2.card-title', t('teacher.writing_create_assignment')),
            h('p.small.muted.mb-0', t('teacher.writing_create_assignment_hint')),
          ),
        ),
        h(
          'button.btn.btn-primary.mt-3',
          { type: 'button', on: { click: openTemplateDialog } },
          h('span', { html: icon('sparkle', { size: 16 }) }),
          ' ',
          t('teacher.writing_create_assignment'),
        ),
      ),
      h(
        'div.card.compact',
        h(
          'div.row.gap-2',
          { style: 'align-items: flex-start' },
          h('span.icon-tile.icon-tile-success', { html: icon('clipboard', { size: 22 }) }),
          h(
            'div',
            h('h2.card-title', t('teacher.writing_grade_texts')),
            h('p.small.muted.mb-0', t('teacher.writing_grade_texts_hint')),
          ),
        ),
        h(
          'button.btn.btn-secondary.mt-3',
          { type: 'button', on: { click: gradeTexts } },
          h('span', { html: icon('clipboard', { size: 16 }) }),
          ' ',
          t('teacher.writing_grade_texts'),
        ),
      ),
    );
  }

  function render() {
    if (disposed) return;
    clear(wrapper);
    wrapper.appendChild(
      h('div.row.between.wrap.mt-4.mb-4',
        h('div',
          h('h1.page-title', t('teacher.writing_title')),
          h('p.muted.mb-0', t('teacher.writing_subtitle')),
        ),
        h('div.row.gap-2',
          h('button.btn.btn-primary', { type: 'button', on: { click: openTemplateDialog } },
            h('span', { html: icon('sparkle', { size: 18 }) }), ' ', t('teacher.writing_new_from_template')),
        ),
      ),
    );
    wrapper.appendChild(renderActionCards());
    if (loading) {
      wrapper.appendChild(h('div.loading-block', { role: 'status' }, h('span.spinner', { 'aria-hidden': 'true' }), h('span', t('common.loading'))));
      return;
    }
    if (loadError) {
      wrapper.appendChild(h('div.card.error-card', h('p.muted', errorMessage(loadError))));
      return;
    }
    if (!activities.length) {
      wrapper.appendChild(emptyState(t('teacher.writing_empty'), t('teacher.writing_empty_hint')));
      return;
    }
    const list = h('div.list');
    for (const activity of activities) {
      const asgs = assignmentsFor(activity.id);
      const row = h('div.list-row.writing-row',
        h('div',
          h('div.strong', activity.title || '—'),
          h('div.small.muted', `${activity.itemCount || 0} ${t('teacher.writing_items')} · ${formatDateTime(activity.updatedAt)}`),
        ),
        statusBadge(activity.status === 'published' ? 'success' : '', activity.status === 'published' ? t('teacher.status_published') : t('teacher.status_draft')),
        h('div.row.gap-1.ml-auto',
          h(
            'button.btn.btn-sm.btn-secondary',
            {
              type: 'button',
              title: t('teacher.publish_activity'),
              'aria-label': t('teacher.publish_activity'),
              on: {
                click: async () => {
                  await openPublishDialog({
                    activityId: activity.id,
                    defaultTitle: activity.title,
                    onPublished: () => load(),
                  });
                  await load();
                },
              },
            },
            h('span', { html: icon('play', { size: 15 }) }),
          ),
          h('a.btn.btn-sm.btn-secondary', { href: `/teacher/edit?id=${encodeURIComponent(activity.id)}` }, t('common.edit')),
          asgs.length
            ? h('a.btn.btn-sm.btn-secondary', { href: `/teacher/writing-monitor?id=${encodeURIComponent(asgs[0].id)}` }, t('teacher.writing_monitor'))
            : null,
          h('button.btn.btn-sm.btn-ghost.text-danger', {
            type: 'button',
            title: t('common.delete'),
            on: {
              click: async () => {
                const ok = await confirmDialog({
                  title: t('teacher.writing_delete_title'),
                  message: t('teacher.writing_delete_confirm', { title: activity.title || '' }),
                  confirmLabel: t('common.delete'),
                  danger: true,
                });
                if (!ok) return;
                try {
                  await del(`/api/activities/${encodeURIComponent(activity.id)}`);
                  toast(t('teacher.deleted'), 'success');
                  load();
                } catch (error) {
                  toast(errorMessage(error), 'error');
                }
              },
            },
          }, h('span', { html: icon('trash', { size: 16 }) })),
        ),
      );
      list.appendChild(row);
    }
    wrapper.appendChild(list);
  }

  render();
  await load();
  return () => {
    disposed = true;
  };
}
