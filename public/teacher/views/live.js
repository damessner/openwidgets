// #/teacher/live?code=XXXX — live worksheet control room.
// Big QR for /l/<code>, session controls (start/next/prev/restart/end),
// audio broadcast (play/pause/replay for all students) and per-task live
// bars (green = correct, red = wrong, grey = open), updated over SSE.
import { t, onLocaleChange, getLocale } from '/lib/i18n.js';
import { get, post, errorMessage } from '/lib/api.js';
import { h, qs, clear, toast, formatNumber } from '/lib/dom.js';
import { icon } from '/lib/icons.js';
import { qrSvg } from '/lib/qr.js';
import { mountItem } from '/render/index.js';
import { joinUrlForCode } from '../lib/core.js';

function absoluteUrl(pathOrUrl) {
  if (!pathOrUrl) return '';
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${window.location.origin}${pathOrUrl}`;
}

function statusKey(status) {
  if (status === 'live') return 'teacher.live_status_live';
  if (status === 'done') return 'teacher.live_status_done';
  return 'teacher.live_status_lobby';
}

export async function mount(root, ctx) {
  const code = String(ctx.params.get('code') || '').trim().toUpperCase();
  ctx.setTitle(t('teacher.live_title'));

  let disposed = false;
  let eventSource = null;
  let state = {
    session: null,
    steps: [],
    stats: { step: null, items: [], participants: [] },
    previewItems: [],
    lastCheck: null,
  };

  const wrapper = h('div.live-view');
  const previewViews = new Map();
  let previewHost = null;
  let timerInput = null;

  function render() {
    if (disposed) return;
    clear(wrapper);
    const session = state.session || {};
    const stats = state.stats || { items: [], participants: [] };

    // --- header: title, code, status --------------------------------------
    const head = h('div.card.compact.mb-4');
    head.appendChild(
      h('div.row.between.wrap.gap-3', [
        h('div', [
          h('h2.card-title.mb-1', { text: `${t('teacher.live_title')}: ${session.activityTitle || session.title || ''}` }),
          h('div.row.gap-2.wrap', [
            h('span.badge', { text: `${t('teacher.live_code')}: ${session.code || code}` }),
            h('span.badge.badge-primary', { text: t(statusKey(session.status)) }),
            h('span.badge', {
              text: t('teacher.live_step', {
                current: formatNumber((session.step || 0) + 1),
                total: formatNumber(session.stepCount || 0),
              }),
            }),
            session.stepExpiresAt
              ? h('span.badge.badge-warning', {
                  text: `⏱ ${new Date(session.stepExpiresAt).toLocaleTimeString(getLocale() === 'de' ? 'de-AT' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
                  title: t('teacher.live_timer_running'),
                })
              : null,
          ]),
        ]),
        h('div.row.gap-2.wrap.items-center', [
          renderControlBtn('start', t('teacher.live_start'), 'play', session.status === 'live'),
          renderControlBtn('prev', t('teacher.live_prev'), 'arrow-left', session.status !== 'live'),
          renderControlBtn('next', t('teacher.live_next'), 'arrow-right', session.status !== 'live'),
          renderControlBtn('restart', t('teacher.live_restart'), 'restart', false),
          renderControlBtn('end', t('teacher.live_end'), 'stop', session.status === 'done'),
          (() => {
            const btn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon('download', { size: 16 }) }), ` ${t('teacher.live_export_csv')}`);
            btn.addEventListener('click', async () => {
              try {
                const res = await fetch(`/api/live/${encodeURIComponent(code)}/export.csv`, { headers: { accept: 'text/csv' } });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const blob = await res.blob();
                const url = URL.createObjectURL(blob);
                const a = h('a', { href: url, download: `live-${code}-results.csv` });
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 4000);
                toast(t('teacher.live_export_ok'), 'info');
              } catch (error) {
                toast(errorMessage(error), 'error');
              }
            });
            return btn;
          })(),
          h('label.row.gap-1.items-center.small.muted.mb-0', { title: t('teacher.live_timer_help') }, [
            h('span', { html: icon('timer', { size: 15 }) }),
            (timerInput = h('input.input.input-sm', {
              type: 'number',
              min: 1,
              max: 600,
              step: 1,
              placeholder: t('teacher.live_timer_placeholder'),
              style: 'width: 5.5rem',
              'aria-label': t('teacher.live_timer_placeholder'),
            })),
            h('span', { text: 'min' }),
          ]),
          timerSetBtn(),
        ]),
      ]),
    );
    wrapper.appendChild(head);

    // --- share: big QR + link ----------------------------------------------
    const share = h('div.card.compact.mb-4');
    const link = session.url ? absoluteUrl(session.url) : joinUrlForCode(code).replace('/a/', '/l/');
    share.appendChild(
      h('div.row.gap-4.wrap.items-start', [
        h('div.qr-wrap.qr-lg', qrSvg(link, { size: 180, title: link })),
        h('div.grow', [
          h('p.tiny.muted.mb-1', t('teacher.join_link')),
          h('div.join-url.selectable', { text: link }),
          h('div.row.gap-2.mt-2', [
            h('button.btn.btn-primary.btn-sm', {
              type: 'button',
              onclick: async () => {
                try {
                  await navigator.clipboard.writeText(link);
                  toast(t('teacher.copy_join_link'), 'info');
                } catch {
                  toast(t('teacher.copy_manual'), 'warning');
                }
              },
            }, t('teacher.copy_join_link')),
          ]),
        ]),
      ]),
    );
    wrapper.appendChild(share);

    // --- audio policy + transport -------------------------------------------
    const policy = (state.session && state.session.audioPolicy) || { broadcast: true, pupilPlay: true, maxPlays: null };
    const audioCard = h('div.card.compact.mb-4');
    audioCard.appendChild(h('h3.card-title', t('teacher.live_audio_title')));
    // where does play go?
    const modeTeacher = h('input', { type: 'radio', name: 'live-audio-mode', id: 'live-audio-teacher', checked: policy.broadcast === false });
    const modeAll = h('input', { type: 'radio', name: 'live-audio-mode', id: 'live-audio-all', checked: policy.broadcast !== false });
    const pupilPlayToggle = h('input', { type: 'checkbox', id: 'live-pupil-play', checked: policy.pupilPlay !== false });
    const maxPlaysInput = h('input.input.input-sm', {
      type: 'number', min: 1, max: 99, step: 1, id: 'live-max-plays',
      style: 'width: 5rem',
      placeholder: '∞',
      value: policy.maxPlays === null || policy.maxPlays === undefined ? '' : String(policy.maxPlays),
    });
    const savePolicyBtn = h('button.btn.btn-sm.btn-primary', { type: 'button' }, t('common.save'));
    savePolicyBtn.addEventListener('click', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/audio-policy`, {
          broadcast: modeAll.checked,
          pupilPlay: pupilPlayToggle.checked,
          maxPlays: maxPlaysInput.value === '' ? null : Number(maxPlaysInput.value),
        });
        toast(t('common.saved'), 'info');
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    audioCard.appendChild(
      h('div.row.wrap.gap-3.items-center.mt-2', [
        h('label.row.gap-1.items-center.small', [modeTeacher, h('span', { text: t('teacher.live_audio_teacher_only') })]),
        h('label.row.gap-1.items-center.small', [modeAll, h('span', { text: t('teacher.live_audio_all') })]),
        h('label.row.gap-1.items-center.small', [pupilPlayToggle, h('span', { text: t('teacher.live_audio_pupil_play') })]),
        h('label.row.gap-1.items-center.small', [h('span', { text: t('teacher.live_audio_max_plays') }), maxPlaysInput]),
        savePolicyBtn,
      ]),
    );
    audioCard.appendChild(
      h('div.row.gap-2.wrap.mt-2', [
        audioBtn('play', t('teacher.live_audio_play'), 'play'),
        audioBtn('pause', t('teacher.live_audio_pause'), 'pause'),
        audioBtn('replay', t('teacher.live_audio_replay'), 'replay'),
      ]),
    );
    audioCard.appendChild(h('p.help.mb-0', t('teacher.live_audio_help')));
    wrapper.appendChild(audioCard);

    // --- current page preview (teacher device playback in teacher-only mode) -
    const previewCard = h('div.card.compact.mb-4');
    previewCard.appendChild(h('h3.card-title', t('teacher.live_step_title')));
    previewHost = h('div.live-preview');
    previewCard.appendChild(previewHost);
    wrapper.appendChild(previewCard);
    renderPreview();

    // --- participants -------------------------------------------------------
    const plist = h('div.card.compact.mb-4');
    plist.appendChild(h('h3.card-title', t('teacher.live_participants', { count: formatNumber(stats.participants.length) })));
    if (stats.participants.length === 0) {
      plist.appendChild(h('p.small.muted.mb-0', t('teacher.live_waiting')));
    } else {
      const rows = h('div.row.wrap.gap-2.mt-2');
      for (const p of stats.participants) {
        rows.appendChild(
          h('span.badge', { class: p.online ? 'badge-primary' : '', title: `${p.status} · ${formatNumber(Math.round(p.score))}/${formatNumber(Math.round(p.maxScore))}` },
            `${p.online ? '● ' : '○ '}${p.name} · ${formatNumber(Math.round(p.score))}P`),
        );
      }
      plist.appendChild(rows);
    }
    wrapper.appendChild(plist);

    // --- live bars per task of the current page -----------------------------
    const res = h('div.card.compact.mb-4');
    const step = stats.step;
    res.appendChild(h('h3.card-title', `${t('teacher.live_results')}${step && step.title ? ` — ${step.title}` : ''}`));
    if (!step || stats.items.length === 0) {
      res.appendChild(h('p.small.muted.mb-0', t('teacher.live_no_items')));
    } else {
      const list = h('div.live-stats.mt-2');
      stats.items.forEach((item, index) => {
        list.appendChild(renderStatBar(item, index));
      });
      res.appendChild(list);
    }
    wrapper.appendChild(res);

    // --- manual check: grade current step / whole worksheet + reveal solutions
    const check = h('div.card.compact.mb-4');
    check.appendChild(h('h3.card-title', t('teacher.live_check_title')));
    const revealToggle = h('input', { type: 'checkbox', id: 'live-reveal-all', checked: !!(session.reveal && session.reveal.show) });
    revealToggle.addEventListener('change', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/reveal`, { show: revealToggle.checked });
        toast(t('common.saved'), 'info');
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    const feedbackToggle = h('input', { type: 'checkbox', id: 'live-feedback', checked: session.instantFeedback !== false });
    feedbackToggle.addEventListener('change', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/feedback`, { instantFeedback: feedbackToggle.checked });
        toast(t('common.saved'), 'info');
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    check.appendChild(
      h('div.row.wrap.gap-2.items-center.mt-2', [
        h('button.btn.btn-sm.btn-primary', {
          type: 'button',
          onclick: async () => {
            try {
              const data = await post(`/api/live/${encodeURIComponent(code)}/check`, { scope: 'step' });
              state.lastCheck = data.check || null;
              render();
              toast(t('teacher.live_checked'), 'info');
            } catch (error) { toast(errorMessage(error), 'error'); }
          },
        }, t('teacher.live_check_step')),
        h('button.btn.btn-sm.btn-secondary', {
          type: 'button',
          onclick: async () => {
            try {
              const data = await post(`/api/live/${encodeURIComponent(code)}/check`, { scope: 'all' });
              state.lastCheck = data.check || null;
              render();
              toast(t('teacher.live_checked'), 'info');
            } catch (error) { toast(errorMessage(error), 'error'); }
          },
        }, t('teacher.live_check_all')),
        h('label.row.gap-1.items-center.small', [revealToggle, h('span', { text: t('teacher.live_reveal') })]),
        h('label.row.gap-1.items-center.small', { title: t('teacher.live_feedback_help') }, [feedbackToggle, h('span', { text: t('teacher.live_feedback') })]),
      ]),
    );
    const lastCheck = state.lastCheck;
    if (lastCheck) {
      check.appendChild(h('p.small.muted.mt-2.mb-1', {
        text: `${t('teacher.live_check_scope_' + (lastCheck.scope === 'all' ? 'all' : 'step'))} · ${t('teacher.live_class_avg')}: ${formatNumber(Math.round(lastCheck.classPercent))}%${lastCheck.classGrade ? ` (${t('teacher.live_grade')} ${lastCheck.classGrade})` : ''}`,
      }));
      const table = h('table.table.mt-1', [
        h('thead', h('tr', [
          h('th', t('teacher.live_col_name')),
          h('th', t('teacher.live_col_score')),
          h('th', '%'),
          h('th', t('teacher.live_grade')),
        ])),
        h('tbody', (lastCheck.participants || []).map((p) => {
          const pct = Math.round(p.percent);
          const bar = h('div.live-stat-bar', { style: 'min-width: 90px' });
          bar.appendChild(h('span.live-stat-seg.live-stat-correct', { style: `width:${pct}%` }));
          bar.appendChild(h('span.live-stat-seg.live-stat-wrong', { style: `width:${Math.max(0, 100 - pct)}%` }));
          return h('tr', [
            h('td', { text: p.name }),
            h('td', { text: `${formatNumber(p.correct)} / ${formatNumber(p.total)}` }),
            h('td', [bar, h('span.small.muted.tabular', { text: ` ${pct}%` })]),
            h('td', { text: p.grade ? String(p.grade) : '—' }),
          ]);
        })),
      ]);
      check.appendChild(table);
    }
    wrapper.appendChild(check);

    if (session.status === 'done') {
      // Ended sessions stay reachable: unique URL + exportable results.
      const done = h('div.card.compact.mb-4');
      done.appendChild(h('h3.card-title', t('teacher.live_final_results')));
      done.appendChild(h('p.small.muted', t('teacher.live_session_done')));
      if (stats.participants.length) {
        const table = h('table.table.mt-2', [
          h('thead', h('tr', [
            h('th', t('teacher.live_col_name')),
            h('th', t('teacher.live_col_status')),
            h('th', t('teacher.live_col_score')),
          ])),
          h('tbody', stats.participants.map((p) => h('tr', [
            h('td', { text: p.name }),
            h('td', { text: p.status === 'submitted' ? t('teacher.live_submitted') : t('teacher.live_in_progress') }),
            h('td', { text: `${formatNumber(Math.round(p.score))} / ${formatNumber(Math.round(p.maxScore))}` }),
          ]))),
        ]);
        done.appendChild(table);
      }
      wrapper.appendChild(done);
    }
  }

  function timerMinutes() {
    if (!timerInput || timerInput.value === '') return null;
    const parsed = Number(timerInput.value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  }

  function renderControlBtn(action, label, iconName, disabled) {
    const btn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon(iconName, { size: 16 }) }), ` ${label}`);
    btn.disabled = !!disabled;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const body = { action };
        const minutes = timerMinutes();
        if (minutes && (action === 'start' || action === 'next' || action === 'restart')) body.timerMinutes = minutes;
        await post(`/api/live/${encodeURIComponent(code)}/control`, body);
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  function timerSetBtn() {
    const setBtn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon('timer', { size: 15 }) }), ` ${t('teacher.live_timer_set')}`);
    setBtn.addEventListener('click', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/timer`, { minutes: timerMinutes() });
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    const clearBtn = h('button.btn.btn-sm.btn-ghost', { type: 'button', title: t('teacher.live_timer_clear') }, t('teacher.live_timer_clear'));
    clearBtn.addEventListener('click', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/timer`, { minutes: null });
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    return h('span.row.gap-1', [setBtn, clearBtn]);
  }

  /** Mount the current step read-only (teacher-only audio playback happens here). */
  function renderPreview() {
    if (!previewHost) return;
    for (const view of previewViews.values()) {
      try {
        if (view.renderer && typeof view.renderer.destroy === 'function') view.renderer.destroy();
      } catch { /* ignore */ }
    }
    previewViews.clear();
    clear(previewHost);
    const items = state.previewItems || [];
    if (!items.length) {
      previewHost.appendChild(h('p.small.muted.mb-0', t('teacher.live_no_items')));
      return;
    }
    const list = h('ul.student-items.compact');
    items.forEach((item, index) => {
      const li = h('li');
      const section = h('section.card.student-item', { dataset: { itemId: item.id } });
      const content = h('div.student-item-content');
      section.appendChild(content);
      const renderer = mountItem(content, {
        item,
        response: null,
        mode: 'preview',
        locale: getLocale(),
        seed: `preview-${item.id}`,
        disabled: true,
      });
      previewViews.set(item.id, { renderer });
      li.appendChild(section);
      list.appendChild(li);
    });
    previewHost.appendChild(list);
  }

  function audioBtn(action, label, iconName) {
    const btn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon(iconName, { size: 16 }) }), ` ${label}`);
    btn.addEventListener('click', async () => {
      const policy = (state.session && state.session.audioPolicy) || { broadcast: true };
      try {
        if (policy.broadcast !== false) {
          // broadcast mode: tell every student device to play/pause/replay
          await post(`/api/live/${encodeURIComponent(code)}/audio`, { action });
        } else {
          // teacher-only mode: play locally in the preview card
          const audios = [...(previewHost ? previewHost.querySelectorAll('audio') : [])];
          for (const audio of audios) {
            if (action === 'play' || action === 'replay') {
              if (action === 'replay') audio.currentTime = 0;
              audio.play().catch(() => {});
            } else {
              audio.pause();
            }
          }
        }
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
    });
    return btn;
  }

  function renderStatBar(item, index) {
    const total = Math.max(item.total, 1);
    const correctPct = (item.correct / total) * 100;
    const wrongPct = (item.wrong / total) * 100;
    const openPct = Math.max(0, 100 - correctPct - wrongPct);
    const row = h('div.live-stat.mb-2');
    row.appendChild(
      h('div.row.between.gap-2', [
        h('span.small', { text: `${index + 1}. ${item.stem ? String(item.stem).slice(0, 80) : item.itemId}` }),
        h('span.small.muted.tabular', { text: `${item.correct} ${t('teacher.live_correct')} · ${item.wrong} ${t('teacher.live_wrong')} · ${item.open} ${t('teacher.live_open')}` }),
      ]),
    );
    const bar = h('div.live-stat-bar');
    bar.appendChild(h('span.live-stat-seg.live-stat-correct', { style: `width:${correctPct}%` }));
    bar.appendChild(h('span.live-stat-seg.live-stat-wrong', { style: `width:${wrongPct}%` }));
    bar.appendChild(h('span.live-stat-seg.live-stat-open', { style: `width:${openPct}%` }));
    row.appendChild(bar);
    return row;
  }

  async function load() {
    const data = await get(`/api/live/${encodeURIComponent(code)}/teacher`, { signal: ctx.signal });
    if (disposed) return;
    state.session = data.session;
    state.steps = data.steps || [];
    state.stats = data.stats || { items: [], participants: [] };
    state.previewItems = Array.isArray(data.previewItems) ? data.previewItems : [];
    state.lastCheck = data.lastCheck || null;
    render();
  }

  function connectStream() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`/api/live/${encodeURIComponent(code)}/stream`);
    eventSource.onmessage = (event) => {
      if (disposed) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data.type === 'snapshot') {
        state.session = data.session || state.session;
        state.steps = data.steps || state.steps;
        state.stats = data.stats || state.stats;
        state.previewItems = Array.isArray(data.previewItems) ? data.previewItems : state.previewItems;
        state.lastCheck = data.lastCheck || state.lastCheck;
        render();
      } else if (data.type === 'check') {
        state.lastCheck = data.check || state.lastCheck;
        render();
      } else if (data.type === 'stats') {
        state.stats = data.stats || state.stats;
        render();
      } else if (data.type === 'session') {
        state.session = data.session || state.session;
        if (data.stats) state.stats = data.stats;
        if (Array.isArray(data.previewItems)) state.previewItems = data.previewItems;
        render();
      } else if (data.type === 'participant') {
        if (data.stats) state.stats = data.stats;
        if (data.participant) {
          const list = state.stats.participants || [];
          const idx = list.findIndex((p) => p.id === data.participant.id);
          if (idx >= 0) list[idx] = { ...list[idx], ...data.participant };
          else list.push(data.participant);
        }
        render();
      }
    };
    eventSource.onerror = () => {
      /* EventSource reconnects automatically */
    };
  }

  const localeUnsub = onLocaleChange(() => {
    if (!disposed) render();
  });
  ctx.signal.addEventListener('abort', () => {
    disposed = true;
    localeUnsub();
    if (eventSource) eventSource.close();
  });

  clear(root);
  root.appendChild(wrapper);
  try {
    await load();
  } catch (error) {
    if (!disposed) {
      clear(wrapper);
      wrapper.appendChild(h('div.card', h('p', { text: errorMessage(error) })));
    }
  }
  connectStream();
}
