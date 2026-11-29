// #/teacher/live?code=XXXX — live worksheet control room.
// Big QR for /l/<code>, session controls (start/next/prev/restart/end),
// audio broadcast (play/pause/replay for all students) and per-task live
// bars (green = correct, red = wrong, grey = open), updated over SSE.
import { t, onLocaleChange } from '/lib/i18n.js';
import { get, post, errorMessage } from '/lib/api.js';
import { h, qs, clear, toast, formatNumber } from '/lib/dom.js';
import { icon } from '/lib/icons.js';
import { qrSvg } from '/lib/qr.js';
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
  };

  const wrapper = h('div.live-view');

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
          ]),
        ]),
        h('div.row.gap-2', [
          renderControlBtn('start', t('teacher.live_start'), 'play', session.status === 'live'),
          renderControlBtn('prev', t('teacher.live_prev'), 'arrow-left', session.status !== 'live'),
          renderControlBtn('next', t('teacher.live_next'), 'arrow-right', session.status !== 'live'),
          renderControlBtn('restart', t('teacher.live_restart'), 'restart', false),
          renderControlBtn('end', t('teacher.live_end'), 'stop', session.status === 'done'),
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

    // --- audio broadcast ----------------------------------------------------
    const audioCard = h('div.card.compact.mb-4');
    audioCard.appendChild(h('h3.card-title', t('teacher.live_step_title')));
    audioCard.appendChild(
      h('div.row.gap-2.wrap.mt-2', [
        audioBtn('play', t('teacher.live_audio_play'), 'play'),
        audioBtn('pause', t('teacher.live_audio_pause'), 'pause'),
        audioBtn('replay', t('teacher.live_audio_replay'), 'replay'),
      ]),
    );
    wrapper.appendChild(audioCard);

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

    if (session.status === 'done') {
      wrapper.appendChild(h('p.small.muted', t('teacher.live_session_done')));
    }
  }

  function renderControlBtn(action, label, iconName, disabled) {
    const btn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon(iconName, { size: 16 }) }), ` ${label}`);
    btn.disabled = !!disabled;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await post(`/api/live/${encodeURIComponent(code)}/control`, { action });
        await load();
      } catch (error) {
        toast(errorMessage(error), 'error');
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  function audioBtn(action, label, iconName) {
    const btn = h('button.btn.btn-sm.btn-secondary', { type: 'button' }, h('span', { html: icon(iconName, { size: 16 }) }), ` ${label}`);
    btn.addEventListener('click', async () => {
      try {
        await post(`/api/live/${encodeURIComponent(code)}/audio`, { action });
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
        render();
      } else if (data.type === 'stats') {
        state.stats = data.stats || state.stats;
        render();
      } else if (data.type === 'session') {
        state.session = data.session || state.session;
        if (data.stats) state.stats = data.stats;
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
