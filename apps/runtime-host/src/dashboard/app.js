(() => {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const state = {
    token: sessionStorage.getItem('grokbot_runtime_token') || '',
    agents: [], roles: [], providers: [], tasks: [], approvals: [], mcpServers: [],
    selectedAgent: '', currentAgent: null, runtime: null, currentView: 'workspace', toastTimer: null
  };

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }
  function pretty(value) {
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }
  function setMessage(id, message, success = false) {
    const element = document.getElementById(id);
    if (!element) return;
    element.textContent = message || '';
    element.className = 'form-message' + (success ? ' success-text' : '');
  }
  function toast(message) {
    const element = $('#toast');
    element.textContent = message;
    element.classList.add('visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => element.classList.remove('visible'), 3600);
  }
  function setConnected(connected, message = '') {
    $('#connection-dot').classList.toggle('online', connected);
    $('#connection-label').textContent = connected ? 'Connected' : 'Disconnected';
    $('#refresh-all').disabled = !connected;
    $('#global-agent-select').disabled = !connected;
    $('#connect-panel').classList.toggle('hidden', connected);
    $('#settings-health').textContent = connected ? 'Healthy / authenticated' : 'Not connected';
    if (message) $('#connect-message').textContent = message;
  }
  function statusPill(value) {
    const status = String(value ?? 'unknown').toLowerCase();
    const tone = ['completed', 'healthy', 'running', 'connected'].includes(status)
      ? 'success' : ['pending', 'queued', 'stalled', 'not_configured'].includes(status)
        ? 'warning' : ['failed', 'cancelled', 'unhealthy', 'unreachable'].includes(status) ? 'danger' : '';
    return '<span class="pill ' + tone + '">' + esc(value ?? 'unknown') + '</span>';
  }
  async function api(route, options = {}) {
    if (!state.token) throw new Error('Connect to the runtime host first.');
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', 'Bearer ' + state.token);
    if (options.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await fetch(route, { ...options, headers, cache: 'no-store' });
    const text = await response.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); }
      catch { data = { raw: text }; }
    }
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }
  function switchView(view) {
    state.currentView = view;
    document.querySelectorAll('.view').forEach((item) => item.classList.toggle('active', item.id === 'view-' + view));
    document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
    const titles = {
      overview: 'Overview', agents: 'Agents', workspace: 'Chat',
      tasks: 'Tasks & history', providers: 'Models & providers', tools: 'Universal tools',
      mcp: 'MCP servers', approvals: 'Approvals', diagnostics: 'Diagnostics', settings: 'Settings'
    };
    document.title = 'GrokBot · ' + (titles[view] || 'Workspace');
    if (view === 'workspace' || view === 'tools') refreshAgentDetails().catch((error) => toast(error.message));
    if (view === 'diagnostics') refreshDiagnostics().catch((error) => toast(error.message));
  }
  function modelRefs() {
    return state.providers.flatMap((provider) => (provider.models || []).map((model) => ({
      value: provider.id + '/' + model.id,
      label: provider.id + ' / ' + model.id,
      provider, model
    })));
  }
  function modelOptions(selected = '', includeDefault = true) {
    const items = modelRefs();
    const placeholder = includeDefault
      ? '<option value="">Use system default</option>'
      : '<option value="">Select a configured model</option>';
    return placeholder + items.map((item) =>
      '<option value="' + esc(item.value) + '"' + (item.value === selected ? ' selected' : '') + '>' +
      esc(item.label) + (item.model.capabilities.tools ? ' · tools' : '') +
      (item.model.capabilities.vision ? ' · vision' : '') + '</option>'
    ).join('');
  }
  function renderRoleOptions() {
    $('#new-agent-role').innerHTML = state.roles.map((role) =>
      '<option value="' + esc(role.id) + '">' + esc(role.id) + ' — ' + esc(role.description) + '</option>'
    ).join('');
  }
  function renderGlobalAgentSelect() {
    const previous = state.selectedAgent;
    $('#global-agent-select').innerHTML = '<option value="">Select an agent</option>' + state.agents.map((agent) =>
      '<option value="' + esc(agent.agentId) + '">' + esc(agent.config?.name || agent.agentId) + ' (' + esc(agent.agentId) + ')</option>'
    ).join('');
    if (state.agents.some((agent) => agent.agentId === previous)) {
      $('#global-agent-select').value = previous;
    } else {
      state.selectedAgent = state.agents[0]?.agentId || '';
      $('#global-agent-select').value = state.selectedAgent;
    }
    const sidebar = $('#sidebar-agent-list');
    if (sidebar) sidebar.innerHTML = state.agents.length ? state.agents.map((agent) => {
      const config = agent.config || {}, name = config.name || agent.agentId;
      const selected = agent.agentId === state.selectedAgent;
      const running = state.tasks.some((task) => task.agentId === agent.agentId && task.status === 'running');
      return '<button type="button" class="sidebar-agent-row' + (selected ? ' is-selected' : '') + '" data-action="select-agent" data-agent="' + esc(agent.agentId) + '" aria-current="' + (selected ? 'true' : 'false') + '">' +
        '<span class="sidebar-agent-avatar">' + esc(String(name).trim().charAt(0).toUpperCase() || 'G') + '</span>' +
        '<span class="sidebar-agent-copy"><strong>' + esc(name) + '</strong><small>' + esc(running ? 'Working…' : (config.role || 'AI teammate')) + '</small></span>' +
        (running ? '<span class="sidebar-agent-status" aria-label="Working"></span>' : '') + '</button>';
    }).join('') : '<p class="muted tiny sidebar-empty">No agents yet. Create one in Agents.</p>';
  }
  function renderAgentList() {
    const target = $('#agent-list');
    if (!state.agents.length) {
      target.className = 'stack-list empty-state';
      target.textContent = 'No agents have been created.';
      return;
    }
    target.className = 'stack-list';
    target.innerHTML = state.agents.map((agent) => {
      const config = agent.config || {};
      return '<div class="list-row"><div class="list-row-main"><strong>' + esc(config.name || agent.agentId) +
        '</strong><small>' + esc(agent.agentId) + ' · ' + esc(config.role || 'custom') +
        ' · ' + esc(config.model || 'system default') + '</small></div><div class="row-actions">' +
        statusPill(config.role || 'custom') +
        '<button class="button button-quiet" data-action="select-agent" data-agent="' + esc(agent.agentId) + '">Open</button></div></div>';
    }).join('');
  }
  function renderOverview() {
    const running = state.tasks.filter((task) => task.status === 'running').length;
    const configured = state.providers.filter((provider) => provider.configured).length;
    $('#metric-agents').textContent = state.agents.length;
    $('#metric-running').textContent = running;
    $('#metric-approvals').textContent = state.approvals.length;
    $('#metric-providers').textContent = configured + ' / ' + state.providers.length;
    $('#overview-agents').className = 'stack-list';
    $('#overview-agents').innerHTML = state.agents.length ? state.agents.slice(0, 7).map((agent) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(agent.config?.name || agent.agentId) +
      '</strong><small>' + esc(agent.agentId) + ' · ' + esc(agent.config?.role || 'custom') + '</small></div>' +
      '<button class="text-button" data-action="select-agent" data-agent="' + esc(agent.agentId) + '">Open →</button></div>'
    ).join('') : '<div class="empty-state">No agents registered.</div>';
    $('#overview-tasks').className = 'stack-list';
    $('#overview-tasks').innerHTML = state.tasks.length ? state.tasks.slice(0, 7).map((task) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(task.input || task.taskId) +
      '</strong><small>' + esc(task.agentId) + ' · ' + esc(task.taskId) + '</small></div>' +
      statusPill(task.status) + '</div>'
    ).join('') : '<div class="empty-state">No task records.</div>';
  }
  function renderTasks() {
    const target = $('#task-list');
    if (!state.tasks.length) {
      target.className = 'panel stack-list empty-state';
      target.textContent = 'No task records.';
      return;
    }
    target.className = 'panel stack-list';
    target.innerHTML = state.tasks.map((task) => {
      const events = (task.events || []).slice(-30);
      return '<article class="task-row"><div class="task-meta"><div class="list-row-main"><strong>' +
        esc(task.input || task.taskId) + '</strong><small>' + esc(task.agentId) + ' · ' + esc(task.taskId) +
        (task.parentTask ? ' · parent ' + esc(task.parentTask.agentId + '/' + task.parentTask.taskId) : '') +
        '</small></div>' + statusPill(task.status) + '</div><details class="task-details"><summary class="text-button">Inspect task events (' +
        events.length + ')</summary><div>' + events.map((event) =>
          '<div class="event-row"><strong>' + esc(event.type || 'event') + '</strong> · ' +
          esc(event.at || '') + '<pre class="code-panel">' + esc(pretty(event)) + '</pre></div>'
        ).join('') + (task.output ? '<pre class="code-panel">' + esc(task.output) + '</pre>' : '') +
        (task.error ? '<pre class="code-panel">' + esc(task.error) + '</pre>' : '') +
        '</div></details></article>';
    }).join('');
  }
  function renderProviders() {
    const target = $('#provider-list');
    if (!state.providers.length) {
      target.className = 'provider-grid empty-state';
      target.textContent = 'No provider manager is enabled. Set provider environment configuration and restart the runtime.';
      return;
    }
    target.className = 'provider-grid';
    target.innerHTML = state.providers.map((provider) => {
      const models = provider.models || [];
      return '<article class="provider-card"><div class="panel-heading"><div><h3>' + esc(provider.id) +
        '</h3><small class="muted">' + esc(provider.protocol) + ' · ' + (provider.local ? 'local' : 'cloud') +
        '</small></div>' + statusPill(provider.configured ? 'configured' : 'not_configured') +
        '</div><div class="row-actions"><button class="button button-quiet" data-action="provider-health" data-provider="' +
        esc(provider.id) + '">Check health</button><span class="muted tiny" id="provider-health-' + esc(provider.id) + '"></span></div>' +
        (models.length ? models.map((model) =>
          '<div class="model-row"><strong>' + esc(model.id) + '</strong><small class="muted">Context ' +
          esc(model.contextWindow ?? 'unspecified') + ' · max output ' + esc(model.maxOutputTokens) +
          '</small><div class="capabilities">' +
          ['tools', 'vision', 'streaming'].map((key) => '<span class="capability ' +
            (model.capabilities?.[key] ? '' : 'off') + '">' + key + ': ' + (model.capabilities?.[key] ? 'yes' : 'no') + '</span>'
          ).join('') + '</div>' +
          (model.pricing?.inputPerMillionUSD !== null || model.pricing?.outputPerMillionUSD !== null
            ? '<small class="muted">Configured price / million: ' + esc(model.pricing?.inputPerMillionUSD ?? '—') +
              ' in · ' + esc(model.pricing?.outputPerMillionUSD ?? '—') + ' out</small>' : '') +
          '</div>'
        ).join('') : '<p class="muted tiny">No models configured for this provider.</p>') + '</article>';
    }).join('');
  }
  function renderApprovals() {
    const target = $('#approval-list');
    if (!state.approvals.length) {
      target.className = 'stack-list panel empty-state';
      target.textContent = 'No pending approvals.';
      return;
    }
    target.className = 'stack-list panel';
    target.innerHTML = state.approvals.map((approval) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(approval.toolId || approval.title || approval.id) +
      '</strong><small>' + esc(approval.agentId || '') + ' · ' + esc(approval.taskId || '') +
      ' · ' + esc(approval.reason || approval.permission || '') + '</small></div><div class="row-actions">' +
      '<button class="button button-primary" data-action="approval" data-id="' + esc(approval.id) + '" data-decision="approve">Approve</button>' +
      '<button class="button button-danger" data-action="approval" data-id="' + esc(approval.id) + '" data-decision="deny">Deny</button>' +
      '</div></div>'
    ).join('');
  }
  function renderMcp() {
    const target = $('#mcp-list');
    if (!state.mcpServers.length) {
      target.className = 'stack-list empty-state';
      target.textContent = 'No MCP servers configured.';
      return;
    }
    target.className = 'stack-list';
    target.innerHTML = state.mcpServers.map((server) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(server.name || server.id) +
      '</strong><small>' + esc(server.id) + ' · ' + esc(server.transport || 'transport unknown') +
      ' · ' + esc(server.status || 'configured') + '</small></div><div class="row-actions">' +
      '<button class="button button-quiet" data-action="mcp-health" data-server="' + esc(server.id) + '">Health</button>' +
      '<button class="button button-quiet" data-action="mcp-reconnect" data-server="' + esc(server.id) + '">Reconnect selected agent</button>' +
      '<button class="button button-danger" data-action="mcp-remove" data-server="' + esc(server.id) + '">Remove</button></div></div>'
    ).join('');
  }
  function renderTools(tools) {
    const targets = ['agent-tool-list', 'tools-page-list'];
    for (const id of targets) {
      const target = document.getElementById(id);
      if (!target) continue;
      if (!state.selectedAgent) {
        target.className = 'stack-list empty-state';
        target.textContent = 'Select an agent to view its tool grants.';
        continue;
      }
      if (!tools.length) {
        target.className = 'stack-list empty-state';
        target.textContent = 'No tools are assigned to this agent.';
        continue;
      }
      target.className = 'stack-list';
      target.innerHTML = tools.map((tool) => {
        const groupedRevoke = tool.id === 'agent.delegate' ||
          tool.id.startsWith('terminal.') || tool.id.startsWith('filesystem.') ||
          tool.id.startsWith('mcp.') ||
          ['browser.navigate', 'browser.click', 'browser.fill', 'browser.scroll',
           'browser.tab.select', 'browser.tab.new', 'browser.tab.close',
           'desktop.click', 'desktop.type', 'desktop.key'].includes(tool.id);
        const immutable = ['desktop.screenshot', 'browser.tabs', 'browser.inspect', 'browser.screenshot'].includes(tool.id);
        const action = groupedRevoke
          ? '<button class="button button-danger" data-action="revoke-tool" data-tool="' + esc(tool.id) + '">Revoke capability</button>'
          : immutable ? '<span class="muted tiny">Required read access</span>'
            : '<span class="muted tiny">Role-managed</span>';
        return '<div class="list-row"><div class="list-row-main"><strong>' + esc(tool.name || tool.id) +
          '</strong><small>' + esc(tool.id) + ' · ' + esc(tool.version) + ' · ' + esc(tool.permission || 'assigned') +
          '</small></div>' + action + '</div>';
      }).join('');
    }
  }
  function renderTasksForAgent(tasks) {
    const target = $('#agent-task-list');
    target.className = 'stack-list';
    target.innerHTML = tasks.length ? tasks.slice().reverse().map((task) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(task.input || task.taskId) +
      '</strong><small>' + esc(task.taskId) + ' · ' + esc(task.startedAt || '') + '</small></div>' +
      statusPill(task.status) + '</div>'
    ).join('') : '<div class="empty-state">No tasks for this agent.</div>';
  }

  function renderChatHistory() {
    const target = $('#chat-history-list');
    if (!target) return;
    const recent = state.tasks.filter((task) => task.input).slice(0, 8);
    target.innerHTML = recent.length ? recent.map((task) =>
      '<button type="button" class="chat-history-item" data-action="open-history" data-agent="' +
      esc(task.agentId) + '" data-task="' + esc(task.taskId) + '" title="' + esc(task.input) + '">' +
      esc(task.input.length > 34 ? task.input.slice(0, 34) + '…' : task.input) + '</button>'
    ).join('') : '<p class="muted tiny">No saved task history yet.</p>';
  }

  function populateDelegationTargets() {
    const role = $('#delegation-role')?.value || 'planner';
    const candidates = state.agents.filter((agent) =>
      agent.agentId !== state.selectedAgent && agent.config?.role === role
    );
    $('#delegation-target').innerHTML = candidates.length
      ? candidates.map((agent) => '<option value="' + esc(agent.agentId) + '">' +
        esc(agent.config?.name || agent.agentId) + ' (' + esc(agent.agentId) + ')</option>').join('')
      : '<option value="">No registered ' + esc(role) + ' specialist</option>';
  }
  function renderDelegationHistory(tasks) {
    const target = $('#delegation-history');
    const allEvents = (tasks || []).flatMap((task) => (task.events || [])
      .filter((event) => String(event.type || '').startsWith('delegation.'))
      .map((event) => ({ ...event, parentTaskId: task.taskId, parentStatus: task.status })));
    const completedWorkers = new Set(allEvents.filter((event) =>
      ['delegation.completed', 'delegation.failed'].includes(event.type)
    ).map((event) => event.workerTaskId).filter(Boolean));
    const events = allEvents.sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 20);
    target.className = 'stack-list';
    target.innerHTML = events.length ? events.map((event) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(event.type) +
      '</strong><small>' + esc(event.role || '') + ' · ' + esc(event.workerAgentId || event.targetAgentId || '') +
      ' · ' + esc(event.workerTaskId || '') + '</small></div>' + statusPill(event.status || event.type.split('.').pop()) +
      (event.type === 'delegation.worker.started' && event.parentStatus === 'running' &&
       !completedWorkers.has(event.workerTaskId)
        ? '<button class="button button-danger" data-action="cancel-delegation" data-task="' + esc(event.parentTaskId) + '">Cancel</button>' : '') +
      '</div>'
    ).join('') : '<div class="empty-state">No delegated tasks in this parent yet.</div>';
  }

  function renderResults(results) {
    const target = $('#agent-results');
    target.className = 'stack-list';
    target.innerHTML = results.length ? results.map((result) => {
      const artifact = result.artifactId || result.artifact?.id;
      return '<div class="list-row"><div class="list-row-main"><strong>' + esc(result.toolId || result.id) +
        '</strong><small>' + esc(result.taskId || '') + ' · ' + esc(result.status || '') + '</small></div>' +
        (artifact ? '<button class="text-button" data-action="artifact" data-artifact="' + esc(artifact) + '">Open artifact →</button>' : '') +
        '</div>';
    }).join('') : '<div class="empty-state">No tool results for this agent.</div>';
  }
  function renderDiagnostics() {
    $('#diagnostic-runtime').textContent = pretty(state.runtime || {});
    const tasks = state.tasks.slice(0, 30);
    const events = tasks.flatMap((task) => (task.events || []).slice(-4).map((event) => ({
      agentId: task.agentId, taskId: task.taskId, ...event
    }))).sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 40);
    $('#diagnostic-events').className = 'stack-list';
    $('#diagnostic-events').innerHTML = events.length ? events.map((event) =>
      '<div class="event-row"><strong>' + esc(event.type || 'event') + '</strong> · ' +
      esc(event.agentId) + '/' + esc(event.taskId) + ' · ' + esc(event.at || '') +
      '<pre class="code-panel">' + esc(pretty(event)) + '</pre></div>'
    ).join('') : '<div class="empty-state">No task events are available.</div>';
    const mcp = state.mcpServers;
    $('#diagnostic-mcp').innerHTML = mcp.length ? mcp.map((server) =>
      '<div class="list-row"><div class="list-row-main"><strong>' + esc(server.id) + '</strong><small>' +
      esc(server.status || 'configured') + '</small></div><button class="button button-quiet" data-action="mcp-health" data-server="' +
      esc(server.id) + '">Check</button></div>'
    ).join('') : '<div class="empty-state">No MCP servers configured.</div>';
  }
  async function refreshAll() {
    if (!state.token) return;
    const [health, agents, roles, providers, tasks, approvals, mcp] = await Promise.all([
      fetch('/health', { cache: 'no-store' }).then((response) => response.json()),
      api('/agents'), api('/roles'), api('/providers'), api('/tasks?limit=200'),
      api('/approvals'), api('/mcp/servers')
    ]);
    state.runtime = health;
    state.agents = agents.agents || [];
    state.roles = roles.roles || [];
    state.providers = providers.providers || [];
    state.tasks = tasks.tasks || [];
    state.approvals = approvals.approvals || [];
    state.mcpServers = mcp.servers || [];
    renderRoleOptions();
    renderGlobalAgentSelect();
    $('#new-agent-model').innerHTML = modelOptions();
    $('#agent-model-select').innerHTML = modelOptions();
    $('#runtime-health').textContent = health.ok ? 'Online' : 'Unavailable';
    $('#runtime-health').className = 'pill ' + (health.ok ? 'success' : 'danger');
    $('#runtime-health-detail').textContent = 'Service ' + (health.service || 'runtime host') + ' · version ' + (health.version ?? 'unknown') + ' · ' + location.origin;
    renderAgentList(); renderOverview(); renderTasks(); renderChatHistory(); renderProviders(); renderApprovals(); renderMcp();
  $('#runtime-origin').textContent = location.origin;
    if (state.selectedAgent) await refreshAgentDetails();
  }
  async function refreshAgentDetails() {
    if (!state.selectedAgent) {
      $('#workspace-no-agent').classList.remove('hidden');
      $('#workspace-content').classList.add('hidden');
      renderTools([]);
      return;
    }
    const agentId = state.selectedAgent;
    $('#workspace-no-agent').classList.add('hidden');
    $('#workspace-content').classList.remove('hidden');
    const [agent, tools, tasks, results] = await Promise.all([
      api('/agents/' + encodeURIComponent(agentId)),
      api('/agents/' + encodeURIComponent(agentId) + '/tools'),
      api('/agents/' + encodeURIComponent(agentId) + '/tasks'),
      api('/agents/' + encodeURIComponent(agentId) + '/tool-results')
    ]);
    const config = agent.config || {};
    state.currentAgent = config;
    const delegationPanel = $('#delegation-panel');
    delegationPanel.classList.toggle('hidden', config.role !== 'coordinator' || config.allowDelegation !== true);
    const specialists = ['planner', 'developer', 'researcher', 'browser-operator', 'tester', 'debugger'];
    $('#delegation-role').innerHTML = specialists.map((role) =>
      '<option value="' + esc(role) + '">' + esc(role) + '</option>'
    ).join('');
    populateDelegationTargets();
    $('#workspace-agent-title').textContent = config.name || agentId;
    $('#workspace-agent-subtitle').textContent = (config.role || 'custom') + (config.model ? ' · ' + config.model : '') + ' · ' + agentId;
    $('#agent-model-select').innerHTML = modelOptions(config.model || '', false);
    $('#open-desktop').disabled = false;
    renderTools(tools.tools || []);
    renderTasksForAgent(tasks.tasks || []);
    renderDelegationHistory(tasks.tasks || []);
    renderResults(results.results || []);
  }
  async function refreshDiagnostics() {
    const [health, tasks, mcp] = await Promise.all([
      fetch('/health', { cache: 'no-store' }).then((response) => response.json()),
      api('/tasks?limit=200'), api('/mcp/servers')
    ]);
    state.runtime = health; state.tasks = tasks.tasks || []; state.mcpServers = mcp.servers || [];
    renderDiagnostics();
  }

  function appendChatMessage(role, content, label = '') {
    const transcript = $('#chat-transcript');
    transcript.querySelector('.chat-welcome')?.remove();
    const message = document.createElement('div');
    message.className = 'chat-message ' + role;
    if (label) {
      const heading = document.createElement('span');
      heading.className = 'message-label';
      heading.textContent = label;
      message.append(heading);
    }
    const chunks = String(content ?? '').split(/```/);
    chunks.forEach((chunk, index) => {
      if (index % 2 === 1) {
        const firstBreak = chunk.indexOf('\n');
        const code = firstBreak >= 0 ? chunk.slice(firstBreak + 1) : chunk;
        const wrapper = document.createElement('div');
        wrapper.className = 'chat-code';
        const pre = document.createElement('pre');
        const codeNode = document.createElement('code');
        codeNode.textContent = code.replace(/\n$/, '');
        pre.append(codeNode);
        const copy = document.createElement('button');
        copy.type = 'button'; copy.dataset.action = 'copy-code'; copy.textContent = 'Copy code';
        wrapper.append(pre, copy); message.append(wrapper);
      } else if (chunk) {
        const paragraph = document.createElement('p');
        paragraph.textContent = chunk;
        message.append(paragraph);
      }
    });
    transcript.append(message);
    transcript.scrollTop = transcript.scrollHeight;
    return message;
  }

  async function connect(token) {
    state.token = token;
    const health = await fetch('/health', { cache: 'no-store' }).then((response) => response.json());
    if (!health.ok) throw new Error('Runtime health check failed.');
    await api('/agents');
    sessionStorage.setItem('grokbot_runtime_token', token);
    setConnected(true);
    await refreshAll();
    toast('Connected to the local GrokBot runtime.');
  }

  $('#connect-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const token = $('#runtime-token').value.trim();
    if (!token) return;
    setMessage('connect-message', 'Checking token…');
    try { await connect(token); $('#runtime-token').value = ''; }
    catch (error) { state.token = ''; sessionStorage.removeItem('grokbot_runtime_token'); setConnected(false); setMessage('connect-message', error.message); }
  });
  $('#new-chat').addEventListener('click', () => {
    $('#chat-transcript').innerHTML = '<div class="chat-welcome"><div class="welcome-mark">G</div><h2>What would you like to work on?</h2><p>Start a fresh task with the selected agent. Earlier task runs remain in Chat history.</p></div>';
    $('#chat-input').value = '';
    $('#chat-input').focus();
    switchView('workspace');
  });
  $('#theme-toggle').addEventListener('click', () => {
    const light = document.body.classList.toggle('light-theme');
    localStorage.setItem('grokbot_theme', light ? 'light' : 'dark');
    $('#theme-toggle').textContent = light ? '☾ Dark' : '☼ Theme';
    $('#theme-toggle').setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
  });
  if (localStorage.getItem('grokbot_theme') === 'light') {
    document.body.classList.add('light-theme');
    $('#theme-toggle').textContent = '☾ Dark';
    $('#theme-toggle').setAttribute('aria-label', 'Switch to dark theme');
  }
  $('#disconnect').addEventListener('click', () => {
    state.token = ''; sessionStorage.removeItem('grokbot_runtime_token');
    state.agents = []; state.tasks = []; state.providers = []; state.approvals = []; state.mcpServers = [];
    setConnected(false); toast('Disconnected this tab.');
  });
  $('#refresh-all').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#main-nav').addEventListener('click', (event) => {
    const button = event.target.closest('[data-view]');
    if (button) switchView(button.dataset.view);
  });
  document.addEventListener('click', (event) => {
    const jump = event.target.closest('[data-go]');
    if (jump) switchView(jump.dataset.go);
    const select = event.target.closest('[data-action="select-agent"]');
    if (select) {
      state.selectedAgent = select.dataset.agent;
      $('#global-agent-select').value = state.selectedAgent;
      switchView('workspace');
      refreshAgentDetails().catch((error) => toast(error.message));
    }
  });
  $('#global-agent-select').addEventListener('change', async (event) => {
    state.selectedAgent = event.target.value;
    try { await refreshAgentDetails(); switchView('workspace'); }
    catch (error) { toast(error.message); }
  });

  $('#create-agent-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const agentId = $('#new-agent-id').value.trim();
    const config = { name: $('#new-agent-name').value.trim() || agentId, role: $('#new-agent-role').value };
    if ($('#new-agent-model').value) config.model = $('#new-agent-model').value;
    try {
      await api('/agents', { method: 'POST', body: JSON.stringify({ agentId, config }) });
      setMessage('create-agent-message', 'Agent created.', true);
      state.selectedAgent = agentId;
      await refreshAll(); $('#global-agent-select').value = agentId;
      switchView('workspace');
      toast('Created ' + agentId);
    } catch (error) { setMessage('create-agent-message', error.message); }
  });
  $('#chat-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('#chat-input').value.trim();
    if (!state.selectedAgent || !input) return;
    appendChatMessage('user', input);
    $('#chat-input').value = '';
    const button = $('#chat-form button[type="submit"]');
    button.disabled = true; button.textContent = 'Working…';
    try {
      const result = await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/turn', {
        method: 'POST', body: JSON.stringify({ input })
      });
      appendChatMessage('agent', result.result.output || '(No text output; inspect task events and artifacts.)',
        'AGENT · ' + (result.result.status || 'completed'));
      await refreshAll();
    } catch (error) {
      appendChatMessage('agent', 'Task failed: ' + error.message, 'REQUEST FAILED');
    } finally { button.disabled = false; button.innerHTML = 'Send <span aria-hidden="true">↑</span>'; }
  });
  $('#open-desktop').addEventListener('click', async () => {
    if (!state.selectedAgent) return;
    const viewerWindow = window.open('about:blank', '_blank');
    if (!viewerWindow) { toast('The browser blocked the viewer popup. Allow popups for this local dashboard and retry.'); return; }
    viewerWindow.opener = null;
    try {
      const result = await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/desktop', { method: 'POST' });
      const viewerUrl = result.desktop?.viewerUrl;
      if (!viewerUrl) throw new Error('Desktop manager did not return a viewer URL.');
      viewerWindow.location.href = viewerUrl;
    } catch (error) {
      viewerWindow.close();
      toast('Desktop error: ' + error.message);
    }
  });
  $('#agent-model-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const modelRef = $('#agent-model-select').value;
    if (!modelRef) { setMessage('agent-model-message', 'Select an explicit model; system default cannot be changed from this control.'); return; }
    try {
      await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/model', {
        method: 'PUT', body: JSON.stringify({ model: modelRef })
      });
      setMessage('agent-model-message', 'Model selection saved.', true);
      await refreshAll();
    } catch (error) { setMessage('agent-model-message', error.message); }
  });

  $('#refresh-agents').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#refresh-agent-tasks').addEventListener('click', () => refreshAgentDetails().catch((error) => toast(error.message)));
  $('#refresh-agent-tools').addEventListener('click', () => refreshAgentDetails().catch((error) => toast(error.message)));
  $('#refresh-tasks').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#refresh-providers').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#refresh-approvals').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#refresh-mcp').addEventListener('click', () => refreshAll().catch((error) => toast(error.message)));
  $('#refresh-tools').addEventListener('click', () => refreshAgentDetails().catch((error) => toast(error.message)));
  $('#refresh-diagnostics').addEventListener('click', () => refreshDiagnostics().catch((error) => toast(error.message)));

  $('#grant-tool-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.selectedAgent) return setMessage('grant-tool-message', 'Select an agent first.');
    const toolId = $('#grant-tool-id').value.trim();
    const scopes = $('#grant-tool-scopes').value.split(',').map((value) => value.trim()).filter(Boolean);
    try {
      await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/tools', {
        method: 'POST', body: JSON.stringify({
          toolId, scopes, maxPermissionLevel: $('#grant-tool-level').value
        })
      });
      setMessage('grant-tool-message', 'Tool grant saved.', true);
      await refreshAgentDetails();
    } catch (error) { setMessage('grant-tool-message', error.message); }
  });

  async function invokeAgentTool(toolId, input) {
    if (!state.selectedAgent) throw new Error('Select an agent first.');
    const taskId = (globalThis.crypto?.randomUUID?.() || ('dash-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)));
    return api('/agents/' + encodeURIComponent(state.selectedAgent) + '/tools/' +
      encodeURIComponent(toolId) + '/invoke', {
        method: 'POST', body: JSON.stringify({ input, taskId })
      });
  }

  $('#workspace-file-operation').addEventListener('change', () => {
    const operation = $('#workspace-file-operation').value;
    $('#workspace-query-label').classList.toggle('hidden', operation !== 'search');
    $('#workspace-content-label').classList.toggle('hidden', operation !== 'write');
    $('#workspace-file-path').value = operation === 'list' && !$('#workspace-file-path').value ? '.' : $('#workspace-file-path').value;
    $('#workspace-file-path').required = true;
  });
  $('#workspace-file-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const operation = $('#workspace-file-operation').value;
    const path = $('#workspace-file-path').value.trim() || '.';
    const toolId = ({
      list: 'filesystem.list', read: 'filesystem.read', search: 'filesystem.search',
      write: 'filesystem.write', mkdir: 'filesystem.mkdir'
    })[operation];
    const input = { path };
    if (operation === 'search') input.query = $('#workspace-file-query').value;
    if (operation === 'write') input.content = $('#workspace-file-content').value;
    const output = $('#workspace-file-result');
    output.textContent = 'Running ' + toolId + '…';
    try {
      const response = await invokeAgentTool(toolId, input);
      if (!response.result?.ok) throw new Error(response.result?.error?.message || 'Filesystem tool was denied or failed.');
      const data = response.result.data;
      output.textContent = typeof data?.content === 'string' ? data.content : pretty(data);
      if (operation === 'write') toast('Workspace file saved.');
    } catch (error) {
      output.textContent = 'Operation failed: ' + error.message;
    }
  });

  let activeTerminalCommand = null;
  let terminalPollStop = false;
  function renderTerminalResult(data) {
    const parts = [];
    if (data?.status) parts.push('Status: ' + data.status);
    if (data?.exitCode !== undefined && data.exitCode !== null) parts.push('Exit code: ' + data.exitCode);
    if (data?.stdout) parts.push('STDOUT\n' + data.stdout);
    if (data?.stderr) parts.push('STDERR\n' + data.stderr);
    if (data?.error) parts.push('Error: ' + data.error);
    if (data?.durationMs !== undefined) parts.push('Duration: ' + data.durationMs + ' ms');
    $('#terminal-output').textContent = parts.join('\n\n') || pretty(data);
  }
  $('#terminal-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (activeTerminalCommand) return;
    const command = $('#terminal-command').value.trim();
    const cwd = $('#terminal-cwd').value.trim() || '.';
    if (!command) return;
    terminalPollStop = false;
    $('#terminal-message').textContent = 'Starting isolated command…';
    $('#terminal-output').textContent = '';
    $('#terminal-form button[type="submit"]').disabled = true;
    try {
      const started = await invokeAgentTool('terminal.start', { command, cwd, timeoutMs: 120000, maxOutputBytes: 65536 });
      if (!started.result?.ok) throw new Error(started.result?.error?.message || 'Terminal start was denied.');
      activeTerminalCommand = started.result.data?.commandId;
      if (!activeTerminalCommand) throw new Error('Desktop did not return a command ID.');
      $('#terminal-cancel').disabled = false;
      $('#terminal-message').textContent = 'Command running · ' + activeTerminalCommand;
      const terminalEndStates = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'output_limited', 'interrupted']);
      const deadline = Date.now() + 125000;
      while (!terminalPollStop && Date.now() < deadline) {
        const result = await invokeAgentTool('terminal.poll', { commandId: activeTerminalCommand });
        if (!result.result?.ok) throw new Error(result.result?.error?.message || 'Terminal poll was denied.');
        const data = result.result.data || {};
        renderTerminalResult(data);
        if (terminalEndStates.has(data.status)) {
          $('#terminal-message').textContent = 'Command ' + data.status + '.';
          activeTerminalCommand = null;
          $('#terminal-cancel').disabled = true;
          await refreshAll();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 650));
      }
      if (!terminalPollStop && activeTerminalCommand) {
        $('#terminal-message').textContent = 'Polling stopped at the dashboard deadline; command may still be running. Use Cancel to request termination.';
      }
    } catch (error) {
      $('#terminal-message').textContent = error.message;
    } finally {
      if (!activeTerminalCommand) $('#terminal-form button[type="submit"]').disabled = false;
    }
  });
  $('#terminal-cancel').addEventListener('click', async () => {
    if (!activeTerminalCommand) return;
    terminalPollStop = true;
    try {
      const result = await invokeAgentTool('terminal.cancel', { commandId: activeTerminalCommand });
      if (!result.result?.ok) throw new Error(result.result?.error?.message || 'Cancellation request was denied.');
      $('#terminal-message').textContent = 'Cancellation requested.';
    } catch (error) { $('#terminal-message').textContent = error.message; }
    finally {
      activeTerminalCommand = null;
      $('#terminal-cancel').disabled = true;
      $('#terminal-form button[type="submit"]').disabled = false;
    }
  });

  $('#delegation-role').addEventListener('change', populateDelegationTargets);
  $('#delegation-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.selectedAgent || state.currentAgent?.role !== 'coordinator' || state.currentAgent?.allowDelegation !== true) {
      setMessage('delegation-message', 'Delegation is not enabled for this coordinator.');
      return;
    }
    const role = $('#delegation-role').value;
    const targetAgentId = $('#delegation-target').value;
    const task = $('#delegation-task').value.trim();
    if (!targetAgentId) { setMessage('delegation-message', 'Register a specialist with the selected role first.'); return; }
    try {
      const start = await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/delegations/start', {
        method: 'POST', body: JSON.stringify({ role, targetAgentId, task })
      });
      const result = start.result || {};
      const parentTaskId = result.parentTaskId;
      if (!parentTaskId) throw new Error('Runtime did not return the parent task ID.');
      setMessage('delegation-message', 'Delegated to ' + targetAgentId + ' · task ' + parentTaskId + '. You can cancel while it runs.');
      const deadline = Date.now() + 240000;
      while (Date.now() < deadline) {
        const response = await api('/agents/' + encodeURIComponent(state.selectedAgent) +
          '/tasks/' + encodeURIComponent(parentTaskId));
        const parent = response.task;
        renderDelegationHistory([parent]);
        if (parent.status !== 'running') {
          let summary = parent.output || '';
          try {
            const parsed = JSON.parse(summary);
            summary = parsed.ok
              ? 'Completed by ' + parsed.workerAgentId + ' · child task ' + parsed.workerTaskId
              : 'Delegation ' + (parsed.status || parent.status) + ': ' + (parsed.error || parent.error || 'No result');
          } catch {}
          setMessage('delegation-message', summary || 'Delegation ' + parent.status, parent.status === 'completed');
          await refreshAll();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      setMessage('delegation-message', 'Still running. The task remains visible in Tasks & history; cancellation is available in delegation history.');
      await refreshAll();
    } catch (error) { setMessage('delegation-message', error.message); }
  });

  $('#mcp-connect-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const config = JSON.parse($('#mcp-config').value);
      await api('/mcp/servers', { method: 'POST', body: JSON.stringify(config) });
      setMessage('mcp-message', 'MCP server connected and configured.', true);
      await refreshAll();
    } catch (error) { setMessage('mcp-message', error.message); }
  });

  document.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-action]');
    if (!action) return;
    const name = action.dataset.action;
    try {
      if (name === 'copy-code') {
        const code = action.parentElement.querySelector('code')?.textContent || '';
        await navigator.clipboard.writeText(code);
        action.textContent = 'Copied';
      } else if (name === 'open-history') {
        const task = state.tasks.find((item) => item.taskId === action.dataset.task && item.agentId === action.dataset.agent);
        if (!task) throw new Error('That task is no longer in the loaded history. Refresh and retry.');
        state.selectedAgent = task.agentId;
        $('#global-agent-select').value = task.agentId;
        switchView('workspace');
        await refreshAgentDetails();
        $('#chat-transcript').innerHTML = '';
        appendChatMessage('user', task.input || '(No saved input)');
        appendChatMessage('agent', task.output || task.error || 'No saved output for this task.', 'SAVED TASK · ' + (task.status || 'unknown'));
      } else if (name === 'provider-health') {
        const element = document.getElementById('provider-health-' + action.dataset.provider);
        element.textContent = 'Checking…';
        const result = await api('/providers/' + encodeURIComponent(action.dataset.provider) + '/health', { method: 'POST' });
        element.textContent = result.result.status + (result.result.httpStatus ? ' · HTTP ' + result.result.httpStatus : '');
      } else if (name === 'approval') {
        await api('/approvals/' + encodeURIComponent(action.dataset.id), {
          method: 'POST', body: JSON.stringify({ decision: action.dataset.decision })
        });
        toast('Approval ' + action.dataset.decision + 'd.');
        await refreshAll();
      } else if (name === 'revoke-tool') {
        await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/tools/' + encodeURIComponent(action.dataset.tool), { method: 'DELETE' });
        toast('Revoked ' + action.dataset.tool);
        await refreshAgentDetails();
      } else if (name === 'mcp-remove') {
        if (!window.confirm('Remove MCP server ' + action.dataset.server + '?')) return;
        await api('/mcp/servers/' + encodeURIComponent(action.dataset.server), { method: 'DELETE' });
        await refreshAll();
      } else if (name === 'mcp-reconnect') {
        if (!state.selectedAgent) throw new Error('Select an agent first.');
        await api('/mcp/servers/' + encodeURIComponent(action.dataset.server) + '/agents/' +
          encodeURIComponent(state.selectedAgent) + '/reconnect', { method: 'POST' });
        toast('MCP reconnection requested.');
        await refreshAll();
      } else if (name === 'mcp-health') {
        if (!state.selectedAgent) throw new Error('Select an agent first.');
        const result = await api('/mcp/servers/' + encodeURIComponent(action.dataset.server) + '/agents/' +
          encodeURIComponent(state.selectedAgent) + '/health');
        toast('MCP health: ' + (result.health?.status || result.connection?.status || 'received'));
      } else if (name === 'cancel-delegation') {
        await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/delegations/' +
          encodeURIComponent(action.dataset.task) + '/cancel', { method: 'POST' });
        toast('Delegation cancellation requested.');
        await refreshAgentDetails();
      } else if (name === 'artifact') {
        const result = await api('/agents/' + encodeURIComponent(state.selectedAgent) + '/artifacts/' + encodeURIComponent(action.dataset.artifact));
        const artifact = result.artifact;
        const content = artifact?.content ?? artifact?.text ?? pretty(artifact);
        const modal = document.createElement('dialog');
        modal.className = 'artifact-dialog';
        const title = document.createElement('h2'); title.textContent = 'Artifact ' + action.dataset.artifact;
        const pre = document.createElement('pre'); pre.textContent = typeof content === 'string' ? content : pretty(content);
        const close = document.createElement('button'); close.className = 'button button-primary'; close.textContent = 'Close';
        close.addEventListener('click', () => { modal.close(); modal.remove(); });
        modal.append(title, pre, close); document.body.append(modal); modal.showModal();
      }
    } catch (error) { toast(error.message); }
  });

    // Keep the Grok-style composer compact while allowing longer prompts.
  const chatInput = $('#chat-input');
  function resizeComposer() {
    if (!chatInput) return;
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight, 190) + 'px';
  }
  chatInput?.addEventListener('input', resizeComposer);
  chatInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('#chat-form').requestSubmit();
    }
  });
  $('#chat-form').addEventListener('submit', () => {
    requestAnimationFrame(resizeComposer);
  });
  chatInput?.addEventListener('focus', () => {
    chatInput.closest('.chat-form')?.classList.add('composer-focused');
  });
  chatInput?.addEventListener('blur', () => {
    chatInput.closest('.chat-form')?.classList.remove('composer-focused');
  });

  $('#runtime-origin').textContent = location.origin;
  if (state.token) {
    $('#runtime-token').value = '';
    connect(state.token).catch((error) => {
      state.token = ''; sessionStorage.removeItem('grokbot_runtime_token');
      setConnected(false, error.message);
    });
  } else setConnected(false);
})();
