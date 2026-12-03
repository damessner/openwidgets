// Teacher monitor for a live writing assignment: per participant — draft
// snippet, loop count, latest criteria feedback with progress bars.
import { get, post, uploadAsset, errorMessage } from '/lib/api.js';
import { h, clear, toast } from '/lib/dom.js';
import { t, formatDateTime } from '/lib/i18n.js';
import { icon } from '/lib/icons.js';

export async function mount(root, ctx) {
  ctx.setTitle(t('teacher.writing_monitor_title'));
  const assignmentId = ctx.params.get('id');
  const wrapper = h('div.writing-monitor-view');
  clear(root);
  root.appendChild(wrapper);
  if (!assignmentId) {
    wrapper.appendChild(h('div.card.error-card', h('p', t('teacher.writing_monitor_missing'))));
    return () => {};
  }

  let disposed = false;
  let timer = null;
  let ocrResults = []; // [{assetId, filename, text, confidence, language, error}]
  let ocrBusy = false;

  ctx.onLocaleChange(() => {
    if (!disposed) load();
  });

  async function load() {
    try {
      const data = await get(`/api/writing/monitor/${encodeURIComponent(assignmentId)}`, { signal: ctx.signal });
      if (disposed) return;
      render(data);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (disposed) return;
      clear(wrapper);
      wrapper.appendChild(h('div.card.error-card',
        h('p.muted', errorMessage(error)),
        h('button.btn.btn-primary.btn-sm', { type: 'button', on: { click: load } }, t('common.retry')),
      ));
    }
  }

  function render(data) {
    if (disposed) return;
    clear(wrapper);
    const participants = data.participants || [];
    wrapper.appendChild(
      h('div.row.between.wrap.mt-4.mb-4',
        h('div',
          h('h1.page-title', t('teacher.writing_monitor_title')),
          h('p.muted.mb-0', `${data.activityTitle || ''} · ${data.assignment ? `${t('teacher.code')}: ${data.assignment.code}` : ''} · ${participants.length} ${t('teacher.writing_participants')}`),
        ),
        h('button.btn.btn-secondary.btn-sm', { type: 'button', on: { click: load } }, h('span', { html: icon('refresh', { size: 16 }) }), ' ', t('teacher.refresh')),
      ),
    );
    // --- batch OCR card: upload photos of handwritten essays, transcribe all ---
    const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, hidden: true });
    const ocrBtn = h('button.btn.btn-secondary.btn-sm', { type: 'button' },
      h('span', { html: icon('image', { size: 16 }) }), ' ', t('teacher.writing_ocr_upload'));
    const ocrStatus = h('span.tiny.muted.ml-2');
    ocrBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const files = [...(fileInput.files || [])];
      fileInput.value = '';
      if (!files.length || ocrBusy) return;
      ocrBusy = true;
      ocrBtn.disabled = true;
      try {
        const assetIds = [];
        for (const file of files) {
          const up = await uploadAsset(file);
          if (up && up.asset && up.asset.id) assetIds.push(up.asset.id);
        }
        ocrStatus.textContent = t('teacher.writing_ocr_running', { done: 0, total: assetIds.length });
        const data = await post('/api/llm/ocr-batch', { assetIds, locale: document.documentElement.lang === 'en' ? 'en' : 'de' });
        ocrResults = (data.results || []).map((r) => ({ ...r, participantId: '', itemId: '' }));
        ocrStatus.textContent = t('teacher.writing_ocr_done', { n: ocrResults.length });
        render(data);
        // re-render needs the monitor payload; simplest: trigger load()
        load();
      } catch (error) {
        ocrStatus.textContent = errorMessage(error);
      } finally {
        ocrBusy = false;
        ocrBtn.disabled = false;
      }
    });
    const ocrCard = h('div.card.compact.mb-4.writing-ocr-card',
      h('div.row.between.wrap', [
        h('div', [
          h('h3.card-title.mb-1', t('teacher.writing_ocr_card')),
          h('p.help.mb-0', t('teacher.writing_ocr_help')),
        ]),
        h('div.row.gap-2.items-center', [ocrBtn, fileInput, ocrStatus]),
      ]),
    );
    wrapper.appendChild(ocrCard);
    if (ocrResults.length) {
      const list = h('div.mt-2');
      const allItems = [];
      for (const p of participants) for (const it of p.items || []) allItems.push({ participantId: p.participantId, itemId: it.itemId, label: `${p.name} — ${it.stem || it.itemId}` });
      for (const r of ocrResults) {
        const targetSel = h('select.input.input-sm', { 'aria-label': t('teacher.writing_ocr_target') }, [
          h('option', { value: '', text: t('teacher.writing_ocr_target') }),
          ...allItems.map((a) => h('option', { value: `${a.participantId}|${a.itemId}`, text: a.label })),
        ]);
        const saveBtn = h('button.btn.btn-primary.btn-sm', { type: 'button' }, t('teacher.writing_ocr_save_transcript'));
        saveBtn.addEventListener('click', async () => {
          const [participantId, itemId] = String(targetSel.value || '').split('|');
          if (!participantId || !itemId || !r.text) { toast(t('teacher.writing_ocr_target'), 'warning'); return; }
          saveBtn.disabled = true;
          try {
            await post('/api/writing/transcript', { assignmentId, participantId, itemId, text: r.text, assetId: r.assetId });
            toast(t('teacher.writing_transcript_saved'), 'info');
            load();
          } catch (error) { toast(errorMessage(error), 'error'); } finally { saveBtn.disabled = false; }
        });
        const fbBtn = h('button.btn.btn-secondary.btn-sm', { type: 'button' }, t('teacher.writing_ocr_run_feedback'));
        fbBtn.addEventListener('click', async () => {
          const [participantId, itemId] = String(targetSel.value || '').split('|');
          if (!participantId || !itemId || !r.text) { toast(t('teacher.writing_ocr_target'), 'warning'); return; }
          fbBtn.disabled = true;
          try {
            await post('/api/writing/transcript', { assignmentId, participantId, itemId, text: r.text, assetId: r.assetId });
            await post('/api/writing/feedback-for', { assignmentId, participantId, itemId });
            toast(t('teacher.writing_feedback_started'), 'info');
            load();
          } catch (error) { toast(errorMessage(error), 'error'); } finally { fbBtn.disabled = false; }
        });
        list.appendChild(h('div.row.gap-2.wrap.items-center.mb-1.writing-ocr-row',
          h('span.small.strong', { text: r.filename || r.assetId }),
          r.error
            ? h('span.badge.tiny.badge-danger', { text: r.error })
            : h('span.tiny.muted', { text: t('teacher.writing_ocr_result', { chars: (r.text || '').length }) }),
          targetSel, saveBtn, fbBtn,
        ));
      }
      ocrCard.appendChild(list);
    }
    if (!participants.length) {
      wrapper.appendChild(h('div.card', h('p.help', t('teacher.writing_monitor_empty'))));
      return;
    }
    for (const participant of participants) {
      const card = h('div.card.compact.mb-2.writing-monitor-card');
      card.appendChild(h('div.row.between.wrap',
        h('div',
          h('span.strong', participant.name || '—'),
          h('span.badge.tiny.ml-2', { class: participant.status === 'submitted' ? 'badge-success' : 'badge-info', text: participant.status }),
        ),
        h('span.tiny.muted', participant.lastSeenAt ? formatDateTime(participant.lastSeenAt) : ''),
      ));
      for (const item of participant.items || []) {
        const box = h('div.writing-monitor-item.mt-2');
        box.appendChild(h('div.row.between.wrap',
          h('span.small.strong', item.stem || item.itemId),
          h('span.tiny.muted', t('teacher.writing_loops', { n: item.loopCount }) + (item.draftWords ? ` · ${item.draftWords} Wörter` : '')),
        ));
        if (item.draft) box.appendChild(h('p.small.muted.writing-draft', { text: item.draft + (item.draft.length >= 400 ? ' …' : '') }));
        if (item.transcript && item.transcript.text) {
          const trBox = h('div.writing-transcript.mt-1');
          trBox.appendChild(h('p.tiny.muted.mb-0', { text: `${t('teacher.writing_transcript_label', { chars: item.transcript.text.length })}: ${item.transcript.text.slice(0, 200)}${item.transcript.text.length > 200 ? ' …' : ''}` }));
          const fbBtn = h('button.btn.btn-secondary.btn-sm.mt-1', { type: 'button' }, t('teacher.writing_feedback_for_transcript'));
          fbBtn.addEventListener('click', async () => {
            fbBtn.disabled = true;
            try {
              await post('/api/writing/feedback-for', { assignmentId, participantId: participant.participantId, itemId: item.itemId });
              toast(t('teacher.writing_feedback_started'), 'info');
              load();
            } catch (error) { toast(errorMessage(error), 'error'); } finally { fbBtn.disabled = false; }
          });
          trBox.appendChild(fbBtn);
          box.appendChild(trBox);
        }
        const latest = item.latestFeedback;
        if (latest) {
          if (latest.summary) box.appendChild(h('p.small', { text: latest.summary }));
          if (Array.isArray(latest.criteria)) {
            for (const criterion of latest.criteria) {
              const pct = Math.max(0, Math.min(1, Number(criterion.met) || 0)) * 100;
              const row = h('div.writing-monitor-criterion');
              row.appendChild(h('div.row.between', h('span.tiny', { text: criterion.label }), h('span.tiny.muted', { text: `${Math.round(pct)} %` })));
              const bar = h('div.progress.progress-sm', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct) });
              const fill = h('span');
              fill.style.width = `${pct.toFixed(1)}%`;
              bar.appendChild(fill);
              row.appendChild(bar);
              box.appendChild(row);
            }
          }
        } else {
          box.appendChild(h('p.tiny.muted', { text: t('teacher.writing_no_feedback_yet') }));
        }
        card.appendChild(box);
      }
      wrapper.appendChild(card);
    }
  }

  load();
  timer = setInterval(() => {
    if (!disposed) load();
  }, 15000);
  return () => {
    disposed = true;
    if (timer) clearInterval(timer);
  };
}

