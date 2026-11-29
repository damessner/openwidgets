// #/history?assignment=<id> | ?activity=<id> — who did the exercise and when.
// Per assignment: participants with start/submit times, status, score/grade and
// a link into the grade review (exact worksheet + entered answers, correct/
// wrong); plus all live sessions (active → live room, done → CSV export).
// Per activity: all assignments of that activity.
import { t, getLocale, onLocaleChange } from '/lib/i18n.js';
import { get, errorMessage } from '/lib/api.js';
import { h, clear, toast, formatDateTime, formatNumber } from '/lib/dom.js';
import { icon } from '/lib/icons.js';
import { percentToGrade } from '/shared/activity.js';

function statusBadgeKey(status) {
  if (status === 'graded') return 'teacher.hist_graded';
  if (status === 'submitted') return 'teacher.hist_submitted_status';
  return 'teacher.hist_in_progress';
}

export async function mount(root, ctx) {
  let disposed = false;
  ctx.setTitle(t('teacher.history_title'));
  const wrapper = h('div.history-view');
  clear(root);
  root.appendChild(h('div.loading-block', h('span.spinner', { 'aria-hidden': 'true' }), h('span', t('common.loading'))));

  const assignmentId = String(ctx.params.get('assignment') || '').trim();
  const activityId = String(ctx.params.get('activity') || '').trim();

  async function load() {
    if (disposed) return;
    clear(wrapper);
    wrapper.appendChild(h('div.loading-block', h('span.spinner', { 'aria-hidden': 'true' }), h('span', t('common.loading'))));
    try {
      if (assignmentId) await renderAssignment(wrapper);
      else if (activityId) await renderActivity(wrapper);
      else wrapper.appendChild(h('div.card', h('p', t('teacher.hist_pick'))));
    } catch (error) {
      if (!disposed) {
        clear(wrapper);
        wrapper.appendChild(h('div.card', h('p', { text: errorMessage(error) })));
      }
    }
  }

  async function renderAssignment(host) {
    const [results, liveSessions] = await Promise.all([
      get(`/api/assignments/${encodeURIComponent(assignmentId)}/results`, { signal: ctx.signal }),
      get(`/api/assignments/${encodeURIComponent(assignmentId)}/live-sessions`, { signal: ctx.signal }),
    ]);
    if (disposed) return;
    clear(host);
    const assignment = results.assignment || {};
    const players = results.players || [];

    const head = h('div.card.compact.mb-4');
    head.appendChild(
      h('div.row.between.wrap.gap-3', [
        h('div', [
          h('h2.card-title.mb-1', { text: assignment.title || t('teacher.history_title') }),
          h('div.row.gap-2.wrap', [
            h('span.badge', { text: `${t('teacher.live_code')}: ${assignment.code || '—'}` }),
            h('span.badge', { text: assignment.status === 'open' ? t('teacher.status_open') : t('teacher.status_closed') }),
            h('span.small.muted', `${assignment.activityTitle || ''}`),
          ]),
        ]),
        h('div.row.gap-2', [
          h('a.btn.btn-sm.btn-secondary', { href: `/teacher/assignment?id=${encodeURIComponent(assignmentId)}` }, t('teacher.open_live')),
          h('a.btn.btn-sm.btn-ghost', { href: `/api/assignments/${encodeURIComponent(assignmentId)}/export.csv`, download: '' }, h('span', { html: icon('download', { size: 15 }) }), ` ${t('teacher.export_csv')}`),
        ]),
      ]),
    );
    host.appendChild(head);

    // live sessions of this assignment
    const liveCard = h('div.card.compact.mb-4');
    liveCard.appendChild(h('h3.card-title', t('teacher.live_sessions')));
    const sessions = (liveSessions && liveSessions.sessions) || [];
    if (!sessions.length) {
      liveCard.appendChild(h('p.small.muted.mb-0', t('teacher.live_sessions_empty')));
    } else {
      const table = h('table.table.mt-2', [
        h('thead', h('tr', [h('th', t('teacher.live_code')), h('th', t('teacher.live_col_status')), h('th', t('teacher.live_created')), h('th', t('teacher.live_participants_n', { count: '#' })), h('th', '')])),
        h('tbody', sessions.map((s) => h('tr', [
          h('td', h('span.badge', { text: s.code })),
          h('td', h('span.badge', { class: s.status === 'done' ? '' : 'badge-primary', text: t(s.status === 'done' ? 'teacher.live_status_done' : s.status === 'live' ? 'teacher.live_status_live' : 'teacher.live_status_lobby') })),
          h('td.nowrap.small.muted', s.createdAt ? formatDateTime(s.createdAt) : '—'),
          h('td.num', String(s.participantCount || 0)),
          h('td.row.gap-2', [
            h('a.btn.btn-sm.btn-secondary', { href: `/teacher/live?code=${encodeURIComponent(s.code)}` }, t('teacher.live_open_room')),
            h('a.btn.btn-sm.btn-ghost', { href: `/api/live/${encodeURIComponent(s.code)}/export.csv`, download: '' }, h('span', { html: icon('download', { size: 15 }) })),
          ]),
        ]))),
      ]);
      liveCard.appendChild(table);
    }
    host.appendChild(liveCard);

    // participants: who did it, when, how it went
    const pCard = h('div.card.compact.mb-4');
    pCard.appendChild(h('h3.card-title', t('teacher.hist_participants', { count: formatNumber(players.length) })));
    if (!players.length) {
      pCard.appendChild(h('p.small.muted.mb-0', t('teacher.hist_no_participants')));
    } else {
      const table = h('table.table.mt-2', [
        h('thead', h('tr', [
          h('th', t('teacher.live_col_name')),
          h('th', t('teacher.live_col_status')),
          h('th', t('teacher.hist_started')),
          h('th', t('teacher.hist_submitted')),
          h('th', t('teacher.live_col_score')),
          h('th', '%'),
          h('th', t('teacher.live_grade')),
          h('th', ''),
        ])),
        h('tbody', players.map((p) => {
          const max = Number(p.maxScore) || 0;
          const pct = max > 0 ? Math.round((Number(p.score) / max) * 100) : 0;
          return h('tr', [
            h('td', h('div.strong', p.name || '—'), p.online ? h('span.badge.badge-primary.tiny', '● online') : null),
            h('td', h('span.badge', t(statusBadgeKey(p.status)))),
            h('td.nowrap.small.muted', p.startedAt ? formatDateTime(p.startedAt) : '—'),
            h('td.nowrap.small.muted', p.submittedAt ? formatDateTime(p.submittedAt) : '—'),
            h('td.num', `${formatNumber(Math.round(Number(p.score) || 0))} / ${formatNumber(Math.round(max))}`),
            h('td.num', max > 0 ? `${pct}%` : '—'),
            h('td.num', max > 0 ? String(percentToGrade(pct) ?? '—') : '—'),
            h('td', h('a.btn.btn-sm.btn-secondary', {
              href: `/teacher/grade?assignment=${encodeURIComponent(assignmentId)}&participant=${encodeURIComponent(p.id)}`,
              title: t('teacher.hist_view_answers'),
            }, h('span', { html: icon('eye', { size: 15 }) }), ` ${t('teacher.hist_view')}`)),
          ]);
        })),
      ]);
      pCard.appendChild(table);
    }
    host.appendChild(pCard);
  }

  async function renderActivity(host) {
    const data = await get('/api/assignments', { signal: ctx.signal });
    if (disposed) return;
    clear(host);
    const assignments = ((data && data.assignments) || []).filter((a) => a.activityId === activityId);
    const head = h('div.card.compact.mb-4');
    head.appendChild(h('h2.card-title', t('teacher.hist_activity_assignments')));
    host.appendChild(head);
    const card = h('div.card.compact.mb-4');
    if (!assignments.length) {
      card.appendChild(h('p.small.muted.mb-0', t('teacher.hist_no_assignments')));
    } else {
      card.appendChild(h('table.table', [
        h('thead', h('tr', [h('th', t('common.title')), h('th', t('teacher.live_code')), h('th', t('teacher.live_col_status')), h('th', t('teacher.live_participants_n', { count: '#' })), h('th', t('teacher.live_created')), h('th', '')])),
        h('tbody', assignments.map((a) => h('tr', [
          h('td', h('div.strong', a.title || '—'), h('div.small.muted', a.activityTitle || '')),
          h('td', h('span.badge', { text: a.code || '—' })),
          h('td', h('span.badge', { text: a.status === 'open' ? t('teacher.status_open') : t('teacher.status_closed') })),
          h('td.num', String(a.participantCount ?? 0)),
          h('td.nowrap.small.muted', a.createdAt ? formatDateTime(a.createdAt) : '—'),
          h('td', h('a.btn.btn-sm.btn-secondary', { href: `/teacher/history?assignment=${encodeURIComponent(a.id)}` }, t('teacher.history_open'))),
        ]))),
      ]));
    }
    host.appendChild(card);
  }

  root.appendChild(wrapper);
  const unsub = onLocaleChange(() => { if (!disposed) load(); });
  ctx.signal.addEventListener('abort', () => { disposed = true; unsub(); });
  await load();
  return () => { disposed = true; unsub(); };
}
