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

  function appendMessage(role, text) {
    const box = $('chat-messages');
    const div = document.createElement('div');
    div.className = `msg msg-${role}`;
    div.innerHTML = `<div class="msg-role">${role === 'user' ? 'You' : 'Planner'}</div><div class="msg-body"></div>`;
    div.querySelector('.msg-body').textContent = text;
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

    card.innerHTML = `
      <h3>Build Brief: ${esc(brief.briefId)} <span class="badge">${esc(brief.mode)}</span></h3>
      <div class="field-hint">${esc(brief.summary)}</div>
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
    panel.classList.remove('hidden');
    panel.textContent = `Connected to build job ${jobId}...\n`;

    const es = new EventSource(`/__api/platform/jobs/${jobId}/events`);
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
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

  async function loadSettings() {
    try {
      const s = await api('/settings');
      $('setting-repo-url').value = s.repoUrl || '';
      $('setting-default-branch').value = s.defaultBranch || 'main';
      $('setting-upstream-url').value = s.upstreamUrl || '';
      $('setting-gemini-model').value = s.geminiModel || 'gemini-3.5-flash-lite';
      $('setting-vertex-location').value = s.vertexLocation || 'global';
      $('token-status').textContent = s.hasGitToken ? 'A GitHub token is currently saved in Secret Manager.' : '';
      $('rotation-banner').classList.toggle('hidden', !s.mustRotatePassword);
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

  $('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          repoUrl: $('setting-repo-url').value.trim(),
          defaultBranch: $('setting-default-branch').value.trim() || 'main',
          upstreamUrl: $('setting-upstream-url').value.trim(),
          geminiModel: $('setting-gemini-model').value.trim() || 'gemini-3.5-flash-lite',
          vertexLocation: $('setting-vertex-location').value.trim() || 'global',
          gitToken: $('setting-git-token').value.trim() || undefined,
        }),
      });
      $('setting-git-token').value = '';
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
