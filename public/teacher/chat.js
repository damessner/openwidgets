// Floating helper chatbot (bottom-right corner of the teacher app).
// Talks to POST /api/llm/chat; when the model answers with a
// {"tool":"create_worksheet", ...} JSON line, the widget runs
// /api/llm/generate-worksheet and offers a link into the editor.
import { t, getLocale, onLocaleChange } from '/lib/i18n.js';
import { h, qs, clear, toast } from '/lib/dom.js';
import { get, post, errorMessage } from '/lib/api.js';
import { icon } from '/lib/icons.js';

const LOCAL_FALLBACK = {
  de: 'Der KI-Assistent ist in den Admin-Einstellungen (LLM) nicht aktiviert. Tipp: Arbeitsblätter erstellst du über „Neue Aktivität“ oder mit „KI-Arbeitsblatt generieren“ — Arbeitsblätter live unter /l/<code> mit QR-Code, Timer und Audio-Steuerung.',
  en: 'The AI assistant is not enabled in admin settings (LLM). Tip: create worksheets via "New activity" or "Generate worksheet with AI" — live worksheets run at /l/<code> with QR code, timer and audio controls.',
};

export async function mountChat(host) {
  let llmAvailable = true;
  try {
    const caps = await get('/api/capabilities');
    llmAvailable = !!(caps && caps.llm);
  } catch {
    /* keep default */
  }

  const messages = []; // {role, content, action?}
  let open = false;

  const fab = h(
    'button.chat-fab',
    { type: 'button', 'aria-label': t('teacher.chat_open'), title: t('teacher.chat_title') },
    h('span', { html: icon('sparkle', { size: 22 }) }),
  );
  const panel = h('div.chat-panel', { hidden: true, role: 'dialog', 'aria-label': t('teacher.chat_title') });
  const msgs = h('div.chat-msgs');
  const input = h('input.input.chat-input', {
    type: 'text',
    placeholder: t('teacher.chat_placeholder'),
    'aria-label': t('teacher.chat_placeholder'),
    maxlength: 2000,
  });
  const sendBtn = h('button.btn.btn-primary.btn-sm', { type: 'button' }, t('teacher.chat_send'));
  const head = h('div.chat-head', [
    h('span.chat-head-title', { html: icon('sparkle', { size: 16 }) }, ),
    h('span.chat-head-title', t('teacher.chat_title')),
    h('button.btn.btn-icon.btn-sm.btn-ghost.chat-close', { type: 'button', 'aria-label': t('common.close') }, h('span', { html: icon('x', { size: 16 }) })),
  ]);
  panel.appendChild(head);
  panel.appendChild(msgs);
  panel.appendChild(h('div.chat-input-row', [input, sendBtn]));

  function pushMessage(role, content, action) {
    messages.push({ role, content, action });
    renderMessages();
  }

  function renderMessages() {
    clear(msgs);
    if (!messages.length) {
      msgs.appendChild(h('p.small.muted.chat-empty', t('teacher.chat_welcome')));
    }
    for (const message of messages) {
      const bubble = h(`div.chat-msg.chat-msg-${message.role}`);
      bubble.appendChild(h('div.chat-bubble', { text: message.content }));
      if (message.action && message.action.type === 'open_editor') {
        bubble.appendChild(
          h('a.btn.btn-sm.btn-primary.chat-action', { href: `/teacher/edit?id=${encodeURIComponent(message.action.id)}` }, t('teacher.chat_open_editor')),
        );
      }
      msgs.appendChild(bubble);
    }
    msgs.scrollTop = msgs.scrollHeight;
  }

  function setOpen(next) {
    open = next;
    panel.hidden = !open;
    fab.setAttribute('aria-expanded', String(open));
    if (open) {
      input.focus();
      renderMessages();
    }
  }

  fab.addEventListener('click', () => setOpen(!open));
  head.querySelector('.chat-close').addEventListener('click', () => setOpen(false));

  async function send() {
    const content = input.value.trim();
    if (!content) return;
    input.value = '';
    pushMessage('user', content);
    const thinking = h('div.chat-msg.chat-msg-assistant', h('div.chat-bubble.chat-thinking', h('span.spinner', { 'aria-hidden': 'true' })));
    msgs.appendChild(thinking);
    msgs.scrollTop = msgs.scrollHeight;
    try {
      if (!llmAvailable) {
        pushMessage('assistant', LOCAL_FALLBACK[getLocale()] || LOCAL_FALLBACK.de);
      } else {
        const history = messages.filter((m) => !m.action).map((m) => ({ role: m.role, content: m.content })).slice(-12);
        const data = await post('/api/llm/chat', {
          messages: [...history, { role: 'user', content }],
          context: window.location.pathname,
        });
        const reply = String((data && data.reply) || '');
        // tool call: create a worksheet via the generator
        const toolMatch = reply.match(/\{[^{}]*"tool"\s*:\s*"create_worksheet"[^{}]*\}/);
        if (toolMatch) {
          let tool;
          try {
            tool = JSON.parse(toolMatch[0]);
          } catch {
            tool = null;
          }
          if (tool && tool.topic) {
            pushMessage('assistant', t('teacher.chat_creating', { topic: String(tool.topic).slice(0, 120) }));
            try {
              const created = await post('/api/llm/generate-worksheet', {
                topic: String(tool.topic).slice(0, 300),
                subject: String(tool.subject || '').slice(0, 120),
                grade: String(tool.grade || '').slice(0, 120),
                length: ['short', 'medium', 'long'].includes(tool.length) ? tool.length : 'medium',
                template: tool.template === 'quiz' ? 'quiz' : 'worksheet',
                locale: getLocale(),
              });
              const activityId = created && created.activity && created.activity.id;
              pushMessage('assistant', t('teacher.chat_worksheet_created', { title: (created && created.activity && created.activity.title) || '' }), activityId ? { type: 'open_editor', id: activityId } : null);
            } catch (error) {
              pushMessage('assistant', errorMessage(error));
            }
          } else {
            pushMessage('assistant', reply);
          }
        } else {
          pushMessage('assistant', reply);
        }
      }
    } catch (error) {
      pushMessage('assistant', errorMessage(error));
    } finally {
      const stale = msgs.querySelector('.chat-thinking');
      if (stale) stale.closest('.chat-msg')?.remove();
      renderMessages();
    }
  }

  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      send();
    }
  });

  const unsub = onLocaleChange(() => {
    fab.setAttribute('aria-label', t('teacher.chat_open'));
    fab.title = t('teacher.chat_title');
    input.placeholder = t('teacher.chat_placeholder');
    renderMessages();
  });

  host.appendChild(fab);
  host.appendChild(panel);
  return () => {
    unsub();
    fab.remove();
    panel.remove();
  };
}
