// #/teacher/writing-grade — full-page "Grade texts" flow: name the assignment,
// paste the 4.0 grading rubric (Kriterienkatalog), upload photos of handwritten
// texts. The server creates + publishes the assignment, OCRs each photo
// (verbatim text + handwritten name per sheet), auto-assigns the transcript to
// the matching pupil (participants, then class rosters) and runs the KI
// feedback loop with the rubric. Results are listed on the page; a button
// opens the writing monitor of the new assignment.
import { get, post, uploadAsset, errorMessage } from '/lib/api.js';
import { h, clear, toast } from '/lib/dom.js';
import { t, getLocale } from '/lib/i18n.js';
import { icon } from '/lib/icons.js';
import { navigate } from '../lib/core.js';

export async function mount(root, ctx) {
  ctx.setTitle(t('teacher.writing_grade_page_title'));
  let disposed = false;
  const wrapper = h('div.writing-grade-view');
  clear(root);
  root.appendChild(wrapper);

  ctx.onLocaleChange(() => {
    if (!disposed) render();
  });

  let running = false;
  let resultData = null;
  let latestMonitorId = null;

  async function detectLatestMonitor() {
    try {
      const [actData, asgData] = await Promise.all([
        get('/api/activities', { signal: ctx.signal }),
        get('/api/assignments', { signal: ctx.signal }),
      ]);
      const acts = Array.isArray(actData && actData.activities) ? actData.activities : [];
      const writingIds = new Set(
        acts
          .filter((activity) => {
            const items = activity.definition && Array.isArray(activity.definition.items) ? activity.definition.items : [];
            return items.some((item) => item && item.type === 'writing');
          })
          .map((activity) => activity.id),
      );
      const asgs = Array.isArray(asgData && asgData.assignments) ? asgData.assignments : [];
      const candidates = asgs.filter((assignment) => writingIds.has(assignment.activityId));
      if (!candidates.length) return;
      const openOnes = candidates.filter((assignment) => assignment.status === 'open');
      const pool = openOnes.length ? openOnes : candidates;
      const pick = pool.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
      latestMonitorId = pick.id;
    } catch {
      /* optional convenience link */
    }
  }

  function render() {
    if (disposed) return;
    clear(wrapper);
    const locale = getLocale() === 'en' ? 'en' : 'de';
    const today = new Date().toLocaleDateString(locale === 'en' ? 'en-GB' : 'de-DE');

    wrapper.appendChild(
      h(
        'div.row.between.wrap.mt-4.mb-4',
        h(
          'div',
          h('h1.page-title', t('teacher.writing_grade_page_title')),
          h('p.muted.mb-0', t('teacher.writing_grade_page_subtitle')),
        ),
        h(
          'div.row.gap-2',
          latestMonitorId
            ? h(
                'button.btn.btn-secondary',
                {
                  type: 'button',
                  on: { click: () => navigate(`/teacher/writing-monitor?id=${encodeURIComponent(latestMonitorId)}`) },
                },
                h('span', { html: icon('chart', { size: 16 }) }),
                ' ',
                t('teacher.writing_grade_open_latest_monitor'),
              )
            : null,
          h(
            'a.btn.btn-ghost',
            { href: '/teacher/writing' },
            h('span', { html: icon('arrow-left', { size: 16 }) }),
            ' ',
            t('teacher.nav_writing'),
          ),
        ),
      ),
    );

    // ------------------------------------------------------------------ form
    const titleInput = h('input.input', {
      type: 'text',
      value: `${t('teacher.writing_grade_default_title')} ${today}`,
      maxlength: 200,
    });
    const guideArea = h('textarea.textarea', {
      rows: 8,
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
      h('div.row.end.gap-2.mt-2', submitBtn),
    );

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (running) return;
      const files = Array.from(fileInput.files || []);
      if (!files.length) {
        errorBox.textContent = t('teacher.writing_grade_no_files');
        errorBox.hidden = false;
        return;
      }
      running = true;
      submitBtn.disabled = true;
      errorBox.hidden = true;
      resultData = null;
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
        resultData = data;
        status.textContent = t('teacher.writing_grade_done', {
          matched: data.matched,
          total: assetIds.length,
          unmatched: data.unmatched,
        });
        toast(
          t('teacher.writing_grade_done', { matched: data.matched, total: assetIds.length, unmatched: data.unmatched }),
          data.unmatched ? 'warning' : 'success',
        );
      } catch (error) {
        errorBox.textContent = errorMessage(error);
        errorBox.hidden = false;
        status.textContent = t('teacher.writing_grade_name_hint');
      } finally {
        running = false;
        submitBtn.disabled = false;
        render();
      }
    });

    const formCard = h('div.card.compact.mb-4', h('h2.card-title.mb-3', t('teacher.writing_grade_dialog_title')), form);
    wrapper.appendChild(formCard);

    // --------------------------------------------------------------- results
    if (resultData) {
      const rows = (resultData.results || []).map((entry) => {
        const meta = [
          entry.name
            ? `${t('teacher.writing_grade_detected_name')}: ${entry.name}`
            : t('teacher.writing_grade_no_name'),
          entry.matched
            ? `→ ${entry.participantName}${entry.created ? ` (${t('teacher.writing_grade_new_participant')})` : ''}`
            : t('teacher.writing_grade_unmatched_label'),
          entry.loop ? t('teacher.writing_grade_loop_label', { n: entry.loop }) : '',
          entry.error ? entry.error : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return h(
          'div.list-row',
          h('div', h('div.strong', entry.filename || entry.assetId), h('div.small.muted', meta)),
          h(
            'span.badge.' + (entry.matched ? 'badge-success' : 'badge-warning'),
            entry.matched ? t('teacher.writing_grade_matched_label') : t('teacher.writing_grade_unmatched_label'),
          ),
        );
      });
      const card = h('div.card.compact');
      card.appendChild(h('h2.card-title', t('teacher.writing_grade_results_title')));
      card.appendChild(
        h(
          'p.small.muted',
          `${t('teacher.code')}: ${resultData.code} · ${t('teacher.writing_grade_done', { matched: resultData.matched, total: (resultData.results || []).length, unmatched: resultData.unmatched })}`,
        ),
      );
      card.appendChild(h('div.list', rows));
      card.appendChild(
        h(
          'div.row.gap-2.mt-3',
          h(
            'button.btn.btn-primary',
            {
              type: 'button',
              on: { click: () => navigate(`/teacher/writing-monitor?id=${encodeURIComponent(resultData.assignmentId)}`) },
            },
            h('span', { html: icon('chart', { size: 16 }) }),
            ' ',
            t('teacher.writing_grade_open_monitor'),
          ),
        ),
      );
      wrapper.appendChild(card);
    }
  }

  render();
  await detectLatestMonitor();
  render();

  return () => {
    disposed = true;
  };
}
