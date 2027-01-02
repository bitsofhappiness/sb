(() => {
  const state = {
    sessionId: `sess_${Date.now().toString(36)}`,
    sessions: [],
    activeBrief: null,
    activeJobId: null,
    activeRevision: null,
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  async function api(path, options = {}) {
    const res = await fetch(`/__api/platform${path}`, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function formatInline(raw) {
    let s = esc(raw);
    s = s.replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return s;
  }

  function renderMarkdown(markdown) {
    const src = String(markdown ?? '').replace(/\r\n/g, '\n');
    const segments = src.split(/(```[\s\S]*?```)/g);
    const out = [];

    for (const seg of segments) {
      if (seg.startsWith('```') && seg.endsWith('```')) {
        const inner = seg.slice(3, -3);
        const firstNewline = inner.indexOf('\n');
        const lang = firstNewline >= 0 ? inner.slice(0, firstNewline).trim() : '';
        const code = firstNewline >= 0 ? inner.slice(firstNewline + 1) : inner;
        const langBadge = lang ? `<div class="md-code-lang">${esc(lang)}</div>` : '';
        out.push(`<pre class="md-pre">${langBadge}<code>${esc(code)}</code></pre>`);
        continue;
      }

      const lines = seg.split('\n');
      let listType = null;
      const closeList = () => {
        if (listType) {
          out.push(`</${listType}>`);
          listType = null;
        }
      };

      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();

        if (!trimmed) {
          closeList();
          continue;
        }

        if (/^---+$/.test(trimmed)) {
          closeList();
          out.push('<hr class="md-hr" />');
          continue;
        }

        const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          closeList();
          const level = headingMatch[1].length;
          out.push(`<h${level} class="md-h${level}">${formatInline(headingMatch[2])}</h${level}>`);
          continue;
        }

        const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
        if (quoteMatch) {
          closeList();
          out.push(`<blockquote class="md-quote">${formatInline(quoteMatch[1])}</blockquote>`);
          continue;
        }

        const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed);
        if (ulMatch) {
          if (listType !== 'ul') {
            closeList();
            out.push('<ul class="md-ul">');
            listType = 'ul';
          }
          out.push(`<li>${formatInline(ulMatch[1])}</li>`);
          continue;
        }

        const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
        if (olMatch) {
          if (listType !== 'ol') {
            closeList();
            out.push('<ol class="md-ol">');
            listType = 'ol';
          }
          out.push(`<li>${formatInline(olMatch[1])}</li>`);
          continue;
        }

        closeList();
        out.push(`<p class="md-p">${formatInline(trimmed)}</p>`);
      }
      closeList();
    }

    return out.join('');
  }

  function appendMessage(role, text) {
    const box = $('chat-messages');
    const div = document.createElement('div');
    div.className = `msg msg-${role}`;
    div.innerHTML = `<div class="msg-role">${role === 'user' ? 'You' : 'Planner'}</div><div class="msg-body"></div>`;
    const body = div.querySelector('.msg-body');
    if (role === 'assistant') {
      body.classList.add('md-content');
      body.innerHTML = renderMarkdown(text);
    } else {
      body.textContent = text;
    }
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function renderSessions() {
    const list = $('session-list');
    list.innerHTML = '';
    for (const s of state.sessions) {
      const li = document.createElement('li');
      li.className = `session-item${s.sessionId === state.sessionId ? ' active' : ''}`;
      li.textContent = s.title || s.sessionId;
      li.onclick = () => {
        state.sessionId = s.sessionId;
        $('chat-messages').innerHTML = '';
        for (const m of s.messages) appendMessage(m.role, m.content);
        renderSessions();
      };
      list.appendChild(li);
    }
  }

  function renderBriefCard(brief) {
    const card = $('brief-card');
    if (!brief) {
      card.classList.add('hidden');
      return;
    }
    state.activeBrief = brief;
    card.classList.remove('hidden');

    const costHtml = brief.costActions.length
      ? `
        <div class="cost-alert">
          <strong>Cost &amp; IAM Permission Approval Required:</strong>
          The following cloud resources may incur charges and/or grant IAM permissions to your service account.
          Check each item to explicitly approve before building:
          ${brief.costActions
            .map((c) => {
              const roles = Array.isArray(c.requiredRoles) && c.requiredRoles.length
                ? `<div class="role-badge">Grants IAM: <code>${c.requiredRoles.map(esc).join(', ')}</code></div>`
                : '';
              return `
            <label class="cost-item">
              <input type="checkbox" class="cost-check" value="${esc(c.id)}" />
              <span>
                <strong>${esc(c.resourceKind)}</strong> (${esc(c.spec)}) — est. $${esc(c.estimatedMonthlyUsd)}/mo
                ${roles}
              </span>
            </label>`;
            })
            .join('')}
        </div>
      `
      : '';

    const pagesHtml = Array.isArray(brief.pages) && brief.pages.length
      ? `<div class="field-hint"><strong>Pages:</strong> ${brief.pages.map(esc).join(', ')}</div>`
      : '';
    const apisHtml = Array.isArray(brief.apis) && brief.apis.length
      ? `<div class="field-hint"><strong>APIs:</strong> ${brief.apis.map((a) => `<code>${esc(a.method)} ${esc(a.path)}</code>`).join(', ')}</div>`
      : '';

    card.innerHTML = `
      <h3>Build Brief: ${esc(brief.briefId)} <span class="badge">${esc(brief.mode)}</span></h3>
      <div class="field-hint">${esc(brief.summary)}</div>
      ${pagesHtml}
      ${apisHtml}
      ${costHtml}
      <div class="brief-actions">
        <button id="btn-approve-build" class="btn btn-primary" type="button">Approve &amp; Build Preview</button>
        <button id="btn-dismiss-brief" class="btn btn-ghost" type="button">Dismiss</button>
      </div>
    `;

    $('btn-dismiss-brief').onclick = () => card.classList.add('hidden');
    $('btn-approve-build').onclick = async () => {
      try {
        const checked = Array.from(card.querySelectorAll('.cost-check:checked')).map((el) => el.value);
        await api(`/briefs/${brief.briefId}/approve`, {
          method: 'POST',
          body: JSON.stringify({ costActionIds: checked }),
        });
        const job = await api('/builds', {
          method: 'POST',
          body: JSON.stringify({ briefId: brief.briefId }),
        });
        card.classList.add('hidden');
        streamJob(job.jobId);
      } catch (err) {
        alert(err.message);
      }
    };
  }

  function streamJob(jobId) {
    state.activeJobId = jobId;
    const panel = $('job-stream');
    const badge = $('job-phase-badge');
    if (badge) badge.textContent = 'QUEUED';
    panel.textContent = `Connected to build job ${jobId}...\n`;
    $('logs-drawer').classList.remove('hidden');

    const es = new EventSource(`/__api/platform/jobs/${jobId}/events`);
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (badge && data.phase) badge.textContent = data.phase;
        panel.textContent += `[${data.phase}] ${data.log}\n`;
        panel.scrollTop = panel.scrollHeight;
        if (data.previewUrl) {
          state.activeRevision = data.revisionName || null;
          $('preview-link').href = data.previewUrl;
          $('preview-revision').textContent = data.revisionName || '';
          $('preview-banner').classList.remove('hidden');
          $('btn-promote').disabled = !state.activeRevision;
        }
        if (data.phase === 'READY_FOR_PREVIEW' || data.phase === 'FAILED' || data.phase === 'INTERRUPTED') {
          es.close();
        }
      } catch {
        // Ignore malformed SSE lines.
      }
    };
  }

  function setProviderToggle(provider) {
    const val = provider === 'api-key' ? 'api-key' : 'vertex';
    $('setting-llm-provider').value = val;
    $('provider-vertex').classList.toggle('active', val === 'vertex');
    $('provider-api-key').classList.toggle('active', val === 'api-key');
    $('api-key-field').classList.toggle('hidden', val !== 'api-key');
  }

  function parseOptionalNumber(id) {
    const raw = $(id).value.trim();
    if (!raw) return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }

  async function loadSettings() {
    try {
      const s = await api('/settings');
      $('setting-repo-url').value = s.repoUrl || '';
      $('setting-default-branch').value = s.defaultBranch || 'main';
      $('setting-upstream-url').value = s.upstreamUrl || '';
      setProviderToggle(s.llmProvider || 'vertex');
      $('setting-gemini-model').value = s.geminiModel || 'gemini-3-flash-preview';
      $('setting-vertex-location').value = s.vertexLocation || 'global';
      const gc = s.generationConfig || {};
      $('param-temperature').value = gc.temperature ?? '';
      $('param-top-p').value = gc.topP ?? '';
      $('param-top-k').value = gc.topK ?? '';
      $('param-frequency-penalty').value = gc.frequencyPenalty ?? '';
      $('param-presence-penalty').value = gc.presencePenalty ?? '';
      $('param-max-tokens').value = gc.maxOutputTokens ?? '';
      $('token-status').textContent = s.hasGitToken ? 'A GitHub token is currently saved in Secret Manager.' : '';
      $('api-key-status').textContent = s.hasGeminiApiKey ? 'A Gemini API key is currently saved in Secret Manager.' : '';
      $('rotation-banner').classList.toggle('hidden', !s.mustRotatePassword);
      const versionBadge = $('deployed-version');
      if (versionBadge) {
        versionBadge.textContent = `v${s.version || '2.0.0'} · ${s.commitSha || 'unknown'}`;
      }
    } catch (err) {
      console.error(err);
    }
  }

  async function loadSessions() {
    try {
      const data = await api('/chat/sessions');
      state.sessions = data.sessions || [];
      renderSessions();
    } catch {
      // Ignore on initial boot.
    }
  }

  async function loadHistory() {
    const list = $('history-list');
    list.innerHTML = '<li class="field-hint">Loading history...</li>';
    try {
      const items = await api('/history');
      if (!items.length) {
        list.innerHTML = '<li class="field-hint">No commits found yet.</li>';
        return;
      }
      list.innerHTML = '';
      for (const item of items) {
        const li = document.createElement('li');
        li.className = 'history-item';
        li.innerHTML = `
          <div><strong>${esc(item.summary)}</strong></div>
          <div class="mono field-hint">${esc(String(item.sha).slice(0, 7))} · ${esc(item.timestamp)}</div>
          <div>
            <button class="btn btn-sm" type="button">Preview Rollback</button>
          </div>
        `;
        li.querySelector('button').onclick = async () => {
          try {
            const preview = await api('/rollback/preview', {
              method: 'POST',
              body: JSON.stringify({ targetSha: item.sha }),
            });
            state.activeRevision = preview.revisionName;
            $('preview-link').href = preview.previewUrl;
            $('preview-revision').textContent = preview.revisionName;
            $('preview-banner').classList.remove('hidden');
            $('btn-promote').disabled = false;
            $('history-drawer').classList.add('hidden');
          } catch (err) {
            alert(err.message);
          }
        };
        list.appendChild(li);
      }
    } catch (err) {
      list.innerHTML = `<li class="field-hint">${err.message}</li>`;
    }
  }

  $('chat-form').onsubmit = async (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const message = input.value.trim();
    if (!message) return;
    input.value = '';
    appendMessage('user', message);
    try {
      const data = await api('/chat', {
        method: 'POST',
        body: JSON.stringify({ sessionId: state.sessionId, message }),
      });
      appendMessage('assistant', data.reply);
      if (data.brief) renderBriefCard(data.brief);
      await loadSessions();
    } catch (err) {
      appendMessage('assistant', `Error: ${err.message}`);
    }
  };

  $('btn-new-session').onclick = () => {
    state.sessionId = `sess_${Date.now().toString(36)}`;
    $('chat-messages').innerHTML = '';
    appendMessage('assistant', 'Started a new planning session. Describe what you want to build.');
    renderBriefCard(null);
    renderSessions();
  };

  $('btn-logs').onclick = () => $('logs-drawer').classList.remove('hidden');
  $('btn-clear-logs').onclick = () => {
    $('job-stream').textContent = '';
  };
  $('btn-settings').onclick = () => $('settings-drawer').classList.remove('hidden');
  $('btn-history').onclick = () => {
    $('history-drawer').classList.remove('hidden');
    loadHistory();
  };
  $('btn-rollback').onclick = () => {
    $('history-drawer').classList.remove('hidden');
    loadHistory();
  };

  $('btn-promote').onclick = async () => {
    if (!state.activeRevision) return;
    try {
      const res = await api('/promote', {
        method: 'POST',
        body: JSON.stringify({ jobId: state.activeJobId, revisionName: state.activeRevision }),
      });
      alert(`Promoted revision ${state.activeRevision} to live traffic!\n${res.liveUrl}`);
    } catch (err) {
      alert(err.message);
    }
  };

  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => $(el.dataset.close).classList.add('hidden'));
  });

  $('provider-vertex').onclick = () => setProviderToggle('vertex');
  $('provider-api-key').onclick = () => setProviderToggle('api-key');

  $('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const generationConfig = {
        temperature: parseOptionalNumber('param-temperature'),
        topP: parseOptionalNumber('param-top-p'),
        topK: parseOptionalNumber('param-top-k'),
        frequencyPenalty: parseOptionalNumber('param-frequency-penalty'),
        presencePenalty: parseOptionalNumber('param-presence-penalty'),
        maxOutputTokens: parseOptionalNumber('param-max-tokens'),
      };
      const res = await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          repoUrl: $('setting-repo-url').value.trim(),
          defaultBranch: $('setting-default-branch').value.trim() || 'main',
          upstreamUrl: $('setting-upstream-url').value.trim(),
          llmProvider: $('setting-llm-provider').value,
          geminiApiKey: $('setting-gemini-api-key').value.trim() || undefined,
          geminiModel: $('setting-gemini-model').value.trim() || 'gemini-3-flash-preview',
          vertexLocation: $('setting-vertex-location').value.trim() || 'global',
          generationConfig,
          gitToken: $('setting-git-token').value.trim() || undefined,
        }),
      });
      $('setting-git-token').value = '';
      $('setting-gemini-api-key').value = '';
      $('settings-feedback').textContent = `Saved: ${(res.updatedKeys || []).join(', ') || 'no changes'}`;
      await loadSettings();
    } catch (err) {
      $('settings-feedback').textContent = `Error: ${err.message}`;
    }
  };

  $('password-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/settings/password', {
        method: 'PUT',
        body: JSON.stringify({ newPassword: $('setting-new-password').value }),
      });
      $('setting-new-password').value = '';
      $('password-feedback').textContent = 'Password rotated. Your next request will use the new password.';
      $('rotation-banner').classList.add('hidden');
    } catch (err) {
      $('password-feedback').textContent = `Error: ${err.message}`;
    }
  };

  $('btn-upstream-sync').onclick = async () => {
    $('sync-feedback').textContent = 'Running upstream platform sync...';
    try {
      const res = await api('/upstream/sync', { method: 'POST' });
      $('sync-feedback').textContent = `${res.status}\n${res.logs}`;
    } catch (err) {
      $('sync-feedback').textContent = `Error: ${err.message}`;
    }
  };

  loadSettings();
  loadSessions();
})();
