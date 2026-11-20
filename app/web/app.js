// obot web client — plain ES module, no dependencies, no build step.
// Talks only to the /v1 API described by the backend contract.

const qs = new URLSearchParams(location.search);
const API = (qs.get('api') || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = qs.get('token') || null;

const state = {
  workspaceId: null,
  coordinator: null,
  workerAgent: null,
  tab: 'feed',
  messages: new Map(),
  feed: new Map(),
  attention: new Map(),
  tasks: new Map(),
  triggers: new Map(),
  agents: new Map(),
  roles: new Map(),
  selectedTask: null,
  taskDetail: null,
  transcript: [],
  pending: false,
  lastFeedSeq: null,
  lastEventSeq: null,
  sse: null,
  reconnect: null,
};

const msgNodes = new Map();
let typingNode = null;

const el = {
  wsName: document.getElementById('wsName'),
  modelBadge: document.getElementById('modelBadge'),
  providerText: document.getElementById('providerText'),
  modelText: document.getElementById('modelText'),
  healthState: document.getElementById('healthState'),
  liveState: document.getElementById('liveState'),
  liveText: document.getElementById('liveText'),
  feed: document.getElementById('feed'),
  paneTitle: document.getElementById('paneTitle'),
  paneSub: document.getElementById('paneSub'),
  thread: document.getElementById('thread'),
  empty: document.getElementById('empty'),
  composer: document.getElementById('composer'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  attentionList: document.getElementById('attentionList'),
  attentionCount: document.getElementById('attentionCount'),
  taskCount: document.getElementById('taskCount'),
  tasksList: document.getElementById('tasksList'),
  taskDetail: document.getElementById('taskDetail'),
  taskForm: document.getElementById('taskForm'),
  taskGoal: document.getElementById('taskGoal'),
  taskInput: document.getElementById('taskInput'),
  triggerList: document.getElementById('triggerList'),
  scheduleForm: document.getElementById('scheduleForm'),
  scheduleCron: document.getElementById('scheduleCron'),
  scheduleGoal: document.getElementById('scheduleGoal'),
  agentsList: document.getElementById('agentsList'),
  rolesList: document.getElementById('rolesList'),
  settings: document.getElementById('settings'),
};

function authHeaders() {
  return TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
}

async function apiGet(path) {
  const r = await fetch(`${API}${path}`, { headers: authHeaders() });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

async function apiSend(method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    let detail = '';
    try { detail = (await r.json()).userMessage || ''; } catch (_) { /* ignore */ }
    throw new Error(`${path} -> ${r.status}${detail ? ': ' + detail : ''}`);
  }
  return r.json();
}

const apiPost = (path, body) => apiSend('POST', path, body);
const apiPut = (path, body) => apiSend('PUT', path, body);
const apiPatch = (path, body) => apiSend('PATCH', path, body);
const apiDelete = (path) => apiSend('DELETE', path, undefined);

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function fmtTime(at) {
  if (!at) return '';
  const d = new Date(at);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = String(text);
  return n;
}

function button(label, onClick, className = 'btn') {
  const b = node('button', className, label);
  b.setAttribute('type', 'button');
  b.addEventListener('click', onClick);
  return b;
}

// Untrusted text never reaches innerHTML: build only text nodes and inline elements.
function appendMarkdown(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let m;
  const src = String(text == null ? '' : text);
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.charAt(0) === '`') {
      const code = node('code', '', tok.slice(1, -1));
      parent.appendChild(code);
    } else {
      const strong = node('strong', '', tok.slice(2, -2));
      parent.appendChild(strong);
    }
    last = re.lastIndex;
  }
  if (last < src.length) parent.appendChild(document.createTextNode(src.slice(last)));
}

function buildMessage(m) {
  const wrap = node('div', 'msg ' + (m.from === 'owner' ? 'msg-owner' : 'msg-bot'));
  const meta = node('div', 'msg-meta');
  const who = node('span', 'msg-who', m.from === 'owner' ? 'You' : 'Coordinator');
  const time = node('time', 'msg-time', fmtTime(m.at));
  if (m.at) time.dateTime = m.at;
  meta.append(who, time);
  const bubble = node('div', 'bubble');
  const body = node('div', 'bubble-text');
  appendMarkdown(body, m.text);
  bubble.appendChild(body);
  for (const c of (Array.isArray(m.cards) ? m.cards : [])) {
    if (c && c.kind === 'markdown') {
      const card = node('div', 'card');
      appendMarkdown(card, c.text);
      bubble.appendChild(card);
    }
  }
  wrap.append(meta, bubble);
  return wrap;
}

function buildTyping() {
  const wrap = node('div', 'msg msg-bot typing');
  wrap.setAttribute('aria-label', 'Coordinator is thinking');
  const bubble = node('div', 'bubble typing-bubble');
  for (let i = 0; i < 3; i++) bubble.appendChild(node('i', 'dot'));
  wrap.appendChild(bubble);
  return wrap;
}

function scrollToBottom() {
  el.thread.scrollTop = el.thread.scrollHeight;
}

function renderChat() {
  const msgs = [...state.messages.values()];
  el.empty.style.display = msgs.length ? 'none' : '';
  for (const m of msgs) {
    if (!msgNodes.has(m.id)) {
      const n = buildMessage(m);
      msgNodes.set(m.id, n);
      el.thread.appendChild(n);
    }
  }
  if (state.pending) {
    if (!typingNode) typingNode = buildTyping();
    el.thread.appendChild(typingNode);
  } else if (typingNode) {
    typingNode.remove();
    typingNode = null;
  }
  scrollToBottom();
}

function cardNode(card) {
  if (!card || typeof card !== 'object') return null;
  const wrap = node('div', 'card card-' + card.kind);
  switch (card.kind) {
    case 'markdown':
      appendMarkdown(wrap, card.text);
      return wrap;
    case 'task': {
      const title = node('div', 'card-title', card.title || card.task);
      const meta = node('div', 'card-meta', `${card.state} · ${card.agent}`);
      wrap.append(title, meta);
      wrap.addEventListener('click', () => selectTask(card.task));
      wrap.className += ' clickable';
      return wrap;
    }
    case 'approval': {
      wrap.appendChild(node('div', 'card-title', card.question));
      const opts = node('div', 'card-options');
      for (const option of (card.options || [])) {
        opts.appendChild(button(option, () => answerAttention(card.attention, option)));
      }
      wrap.appendChild(opts);
      return wrap;
    }
    case 'decision': {
      wrap.appendChild(node('div', 'card-title', card.title));
      const table = node('div', 'card-table');
      for (const [k, v] of Object.entries(card.distribution || {})) {
        table.appendChild(node('div', 'card-row', `${k}: ${v}`));
      }
      wrap.append(node('div', 'card-meta', `choice=${card.choice}`), table);
      return wrap;
    }
    case 'diff': {
      for (const file of (card.files || [])) {
        wrap.appendChild(node('div', 'card-title', file.path));
        const pre = node('pre', 'card-pre', file.patch);
        wrap.appendChild(pre);
      }
      return wrap;
    }
    case 'pr': {
      wrap.appendChild(node('div', 'card-title', `${card.repo}#${card.number} ${card.title}`));
      wrap.appendChild(node('div', 'card-meta', card.state));
      return wrap;
    }
    case 'ci': {
      wrap.appendChild(node('div', 'card-title', `${card.repo} ${card.ref} ${card.state}`));
      for (const check of (card.checks || [])) {
        wrap.appendChild(node('div', 'card-row', `${check.name}: ${check.state}`));
      }
      return wrap;
    }
    case 'table': {
      const table = node('div', 'card-table');
      table.appendChild(node('div', 'card-row', (card.columns || []).join(' | ')));
      for (const row of (card.rows || [])) table.appendChild(node('div', 'card-row', row.join(' | ')));
      wrap.appendChild(table);
      return wrap;
    }
    case 'session-link':
      wrap.appendChild(node('div', 'card-title', card.label));
      return wrap;
    default:
      wrap.textContent = JSON.stringify(card);
      return wrap;
  }
}

function renderFeed() {
  const items = [...state.feed.values()].sort((a, b) => b.seq - a.seq).slice(0, 80);
  el.feed.replaceChildren();
  if (!items.length) {
    el.feed.appendChild(node('li', 'feed-empty', 'No activity yet. Agents will appear here when a task runs.'));
    return;
  }
  for (const it of items) {
    const li = node('li', 'feed-item feed-' + (it.kind || 'said'));
    const top = node('div', 'feed-item-top');
    top.append(node('span', 'feed-kind', String(it.kind || 'said').toUpperCase()), node('time', 'feed-time', fmtTime(it.at)));
    li.appendChild(top);
    const text = node('div', 'feed-text', String(it.text == null ? '' : it.text));
    li.appendChild(text);
    for (const c of (Array.isArray(it.cards) ? it.cards : [])) {
      const cn = cardNode(c);
      if (cn) li.appendChild(cn);
    }
    if (it.task) {
      li.appendChild(button('Open task', () => selectTask(it.task), 'btn btn-small'));
    }
    el.feed.appendChild(li);
  }
}

function renderAttention() {
  const open = [...state.attention.values()].filter((a) => a.state === 'open');
  el.attentionCount.textContent = String(open.length);
  el.attentionList.replaceChildren();
  if (!open.length) {
    el.attentionList.appendChild(node('p', 'muted', 'Nothing needs you.'));
    return;
  }
  for (const a of open) {
    const card = node('div', 'attention-card urgency-' + a.urgency);
    card.appendChild(node('div', 'attention-kind', a.kind));
    card.appendChild(node('div', 'attention-question', a.question));
    const opts = node('div', 'card-options');
    for (const option of (a.options || [])) {
      opts.appendChild(button(option, () => answerAttention(a.id, option, option)));
    }
    card.appendChild(opts);
    const free = node('div', 'attention-free');
    const input = node('input', 'attention-input');
    input.setAttribute('placeholder', 'Or type an answer…');
    free.append(input, button('Answer', () => answerAttention(a.id, input.value)));
    card.appendChild(free);
    if (a.task) card.appendChild(button('Open task', () => selectTask(a.task), 'btn btn-small'));
    el.attentionList.appendChild(card);
  }
}

function taskRow(task) {
  const row = node('div', 'task-row task-' + task.state);
  const top = node('div', 'task-row-top');
  top.append(
    node('span', 'task-state state-' + task.state, task.state),
    node('span', 'task-priority', task.priority),
    node('span', 'task-agent', task.agent),
  );
  row.appendChild(top);
  row.appendChild(node('div', 'task-goal', task.goal));
  const controls = node('div', 'task-controls');
  controls.appendChild(button('Open', () => selectTask(task.id), 'btn btn-small'));
  if (task.state === 'queued' || task.state === 'running' || task.state === 'waiting') {
    controls.appendChild(button('Pause', () => taskAction(task.id, 'pause'), 'btn btn-small'));
  }
  if (task.state === 'paused' || task.state === 'blocked' || task.state === 'failed') {
    controls.appendChild(button('Resume', () => taskAction(task.id, 'resume'), 'btn btn-small'));
  }
  controls.appendChild(button('Cancel', () => taskAction(task.id, 'cancel'), 'btn btn-small btn-danger'));
  controls.appendChild(button(task.followed ? 'Unfollow' : 'Follow', () => taskAction(task.id, 'follow', { follow: !task.followed }), 'btn btn-small'));
  row.appendChild(controls);
  return row;
}

function renderTasks() {
  const tasks = [...state.tasks.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  el.taskCount.textContent = String(tasks.filter((t) => t.state !== 'done' && t.state !== 'cancelled').length);
  el.tasksList.replaceChildren();
  if (!tasks.length) {
    el.tasksList.appendChild(node('p', 'muted', 'No tasks yet. Create one above or add a schedule.'));
    return;
  }
  for (const task of tasks) el.tasksList.appendChild(taskRow(task));
}

function renderTaskDetail() {
  el.taskDetail.replaceChildren();
  const d = state.taskDetail;
  if (!d) {
    el.taskDetail.appendChild(node('p', 'muted', 'Select a task to see runs, session and transcript.'));
    return;
  }
  el.taskDetail.appendChild(node('h2', 'detail-title', d.goal));
  el.taskDetail.appendChild(node('div', 'detail-meta', `${d.state} · ${d.priority} · agent ${d.agent} · role ${d.role}`));
  const controls = node('div', 'task-controls');
  if (d.state !== 'cancelled' && d.state !== 'done') {
    controls.appendChild(button('Cancel', () => taskAction(d.id, 'cancel'), 'btn btn-small btn-danger'));
  }
  if (d.state === 'paused' || d.state === 'blocked' || d.state === 'failed') {
    controls.appendChild(button('Resume', () => taskAction(d.id, 'resume'), 'btn btn-small'));
  }
  controls.appendChild(button('Rollover', () => taskAction(d.id, 'rollover'), 'btn btn-small'));
  el.taskDetail.appendChild(controls);

  if (d.session) {
    el.taskDetail.appendChild(node('div', 'detail-meta', `session ${d.session.ref} · ${d.session.runtime.kind} · ${d.session.acpSessionId}`));
  }

  el.taskDetail.appendChild(node('h3', 'detail-sub', 'Runs'));
  const runs = node('div', 'runs');
  for (const run of (d.runs || [])) {
    const r = node('div', 'run-row');
    const disposition = run.disposition ? run.disposition.kind : 'no disposition';
    r.append(
      node('span', 'run-id', run.id),
      node('span', 'run-reason', run.reason),
      node('span', 'run-disposition', disposition),
      node('span', 'run-attempt', `attempt ${run.attempt}`),
    );
    runs.appendChild(r);
  }
  el.taskDetail.appendChild(runs);

  el.taskDetail.appendChild(node('h3', 'detail-sub', 'Transcript'));
  const tr = node('div', 'transcript');
  if (!state.transcript.length) tr.appendChild(node('p', 'muted', 'No transcript yet.'));
  for (const entry of state.transcript) {
    const row = node('div', 'transcript-row');
    row.append(node('span', 'transcript-kind', entry.kind), node('pre', 'transcript-text', String(entry.text).slice(0, 4_000)));
    tr.appendChild(row);
  }
  el.taskDetail.appendChild(tr);
}

function renderTriggers() {
  el.triggerList.replaceChildren();
  const triggers = [...state.triggers.values()];
  if (!triggers.length) {
    el.triggerList.appendChild(node('p', 'muted', 'No schedules or triggers.'));
    return;
  }
  for (const t of triggers) {
    const row = node('div', 'trigger-row');
    row.append(
      node('span', 'trigger-kind', t.kind),
      node('span', 'trigger-state', t.enabled ? 'enabled' : 'disabled'),
      node('span', 'trigger-next', t.nextFireAt || ''),
      node('span', 'trigger-desc', t.kind === 'schedule' ? t.cron : t.kind),
    );
    row.appendChild(button('Fire now', () => fireTrigger(t.id), 'btn btn-small'));
    row.appendChild(button('Delete', () => deleteTrigger(t.id), 'btn btn-small btn-danger'));
    el.triggerList.appendChild(row);
  }
}

function renderAgents() {
  el.agentsList.replaceChildren();
  const agents = [...state.agents.values()];
  if (!agents.length) el.agentsList.appendChild(node('p', 'muted', 'No agents.'));
  for (const a of agents) {
    const row = node('div', 'agent-row');
    row.append(node('span', 'agent-name', a.name), node('span', 'agent-id', a.id), node('span', 'agent-state', a.state));
    if (a.state === 'active') row.appendChild(button('Pause', () => agentAction(a.id, 'pause'), 'btn btn-small'));
    else row.appendChild(button('Resume', () => agentAction(a.id, 'resume'), 'btn btn-small'));
    el.agentsList.appendChild(row);
  }
  el.rolesList.replaceChildren();
  for (const r of [...state.roles.values()]) {
    const row = node('div', 'role-row');
    row.append(node('span', 'role-name', r.name), node('span', 'role-id', r.id), node('span', 'role-executes', r.executes ? 'executes' : 'routes'));
    el.rolesList.appendChild(row);
  }
}

function renderSettings() {
  el.settings.replaceChildren();
  const health = state.health || {};
  const h = node('div', 'settings-block');
  h.appendChild(node('h2', 'section-title', 'Health'));
  for (const c of (health.components || [])) {
    const row = node('div', 'health-row');
    row.append(node('span', 'health-kind', c.kind), node('span', 'health-status', c.status), node('span', 'health-detail', c.detail || ''));
    h.appendChild(row);
  }
  h.appendChild(node('div', 'detail-meta', `stuck runs: ${health.stuckRuns ?? '—'} · open attention: ${health.openAttention ?? '—'}`));
  el.settings.appendChild(h);

  const r = node('div', 'settings-block');
  r.appendChild(node('h2', 'section-title', 'Runtimes'));
  const probe = node('div', 'runtimes', 'Press probe to ask each adapter what it supports.');
  r.appendChild(probe);
  r.appendChild(button('Probe runtimes', async () => {
    try {
      const info = await apiPost('/v1/runners/rnr_local:probe', {});
      probe.replaceChildren();
      for (const rt of info) {
        probe.appendChild(node('div', 'runtime-row', `${rt.name} ${rt.available ? 'available' : 'unavailable'} load=${rt.capabilities.load} resume=${rt.capabilities.resume}`));
      }
    } catch (err) {
      probe.textContent = String(err);
    }
  }));
  el.settings.appendChild(r);
}

function renderAll() {
  renderChat();
  renderFeed();
  renderAttention();
  renderTasks();
  renderTaskDetail();
  renderTriggers();
  renderAgents();
  renderSettings();
}

function setTab(tab) {
  state.tab = tab;
  for (const section of document.querySelectorAll('[data-view]')) {
    section.hidden = section.getAttribute('data-view') !== tab;
  }
  for (const btn of document.querySelectorAll('[data-tab]')) {
    const active = btn.getAttribute('data-tab') === tab;
    btn.classList.toggle('active', active);
  }
  const titles = {
    feed: ['Ambient feed', 'What your agents did and what needs you'],
    attention: ['Needs you', 'One concrete question per item; your answer becomes an owner input'],
    tasks: ['Tasks', 'Durable outcomes with runs, sessions and controls'],
    chat: ['Coordinator', 'A direct line to your workspace coordinator'],
    schedules: ['Schedules', 'Cron triggers with slot dedupe and overlap policy'],
    agents: ['Agents and roles', 'Who does the work and how'],
    settings: ['Settings', 'Health, runtimes and provider'],
  };
  const [title, sub] = titles[tab] || titles.feed;
  el.paneTitle.textContent = title;
  el.paneSub.textContent = sub;
}

function setHealth(status) {
  const s = status || 'down';
  el.healthState.textContent = 'backend ' + s;
  el.healthState.className = 'health health-' + s;
  el.modelBadge.className = 'badge badge-' + s;
}

function setLive(s) {
  el.liveState.className = 'live live-' + s;
  el.liveText.textContent = s === 'live' ? 'live' : s === 'offline' ? 'offline' : 'connecting';
}

async function loadHealth() {
  const h = await apiGet('/v1/health');
  state.health = h;
  const runner = (Array.isArray(h.components) ? h.components : []).find((c) => c.kind === 'runner') || {};
  const detail = runner.detail || '';
  el.providerText.textContent = (detail.match(/provider=(\S+)/) || [])[1] || '—';
  el.modelText.textContent = (detail.match(/model=(\S+)/) || [])[1] || '—';
  setHealth(h.status);
}

async function ensureWorkspace() {
  const r = await apiGet('/v1/workspaces');
  const list = Array.isArray(r.data) ? r.data : [];
  if (list.length) return list[0];
  return apiPost('/v1/workspaces', { name: 'Personal', kind: 'app' });
}

async function refreshChat() {
  const r = await apiGet(`/v1/workspaces/${encodeURIComponent(state.workspaceId)}/chat`);
  for (const m of (Array.isArray(r.data) ? r.data : [])) {
    if (m && m.id != null) state.messages.set(m.id, m);
  }
  renderChat();
}

async function refreshFeed() {
  const r = await apiGet(`/v1/feed?workspace=${encodeURIComponent(state.workspaceId)}`);
  for (const it of (Array.isArray(r.data) ? r.data : [])) {
    if (it && it.seq != null) {
      state.feed.set(it.seq, it);
      if (state.lastFeedSeq == null || it.seq > state.lastFeedSeq) state.lastFeedSeq = it.seq;
    }
  }
  renderFeed();
}

async function refreshAttention() {
  const r = await apiGet(`/v1/attention?workspace=${encodeURIComponent(state.workspaceId)}&state=open`);
  state.attention.clear();
  for (const a of (Array.isArray(r.data) ? r.data : [])) state.attention.set(a.id, a);
  renderAttention();
}

async function refreshTasks() {
  const r = await apiGet(`/v1/tasks?workspace=${encodeURIComponent(state.workspaceId)}`);
  state.tasks.clear();
  for (const t of (Array.isArray(r.data) ? r.data : [])) state.tasks.set(t.id, t);
  renderTasks();
}

async function refreshTriggers() {
  const r = await apiGet(`/v1/triggers?workspace=${encodeURIComponent(state.workspaceId)}`);
  state.triggers.clear();
  for (const t of (Array.isArray(r.data) ? r.data : [])) state.triggers.set(t.id, t);
  renderTriggers();
}

async function refreshAgents() {
  const r = await apiGet(`/v1/agents?workspace=${encodeURIComponent(state.workspaceId)}`);
  state.agents.clear();
  for (const a of (Array.isArray(r.data) ? r.data : [])) state.agents.set(a.id, a);
  state.workerAgent = [...state.agents.values()].find((a) => a.id !== state.coordinator && a.state === 'active')?.id || null;
  renderAgents();
}

async function refreshRoles() {
  const r = await apiGet('/v1/roles');
  state.roles.clear();
  for (const role of (Array.isArray(r.data) ? r.data : [])) state.roles.set(role.id, role);
  renderAgents();
}

async function selectTask(id) {
  if (!id) return;
  state.selectedTask = id;
  try {
    const detail = await apiGet(`/v1/tasks/${encodeURIComponent(id)}`);
    state.taskDetail = detail;
    const run = (detail.runs || [])[0];
    state.transcript = run ? (await apiGet(`/v1/runs/${encodeURIComponent(run.id)}/transcript`)).data || [] : [];
    setTab('tasks');
    renderTaskDetail();
  } catch (err) {
    state.taskDetail = null;
    state.transcript = [];
    renderTaskDetail();
  }
}

async function taskAction(id, verb, body) {
  try {
    await apiPost(`/v1/tasks/${encodeURIComponent(id)}:${verb}`, body || {});
    await Promise.allSettled([refreshTasks(), refreshAttention(), refreshFeed()]);
    if (state.selectedTask === id) await selectTask(id);
  } catch (err) {
    console.error('task action failed', err);
  }
}

async function answerAttention(id, text, option) {
  if (!text) return;
  try {
    await apiPost(`/v1/attention/${encodeURIComponent(id)}:answer`, { text, option });
    await Promise.allSettled([refreshAttention(), refreshTasks(), refreshFeed()]);
    setTimeout(() => {
      refreshAttention().catch(() => {});
      refreshTasks().catch(() => {});
      refreshFeed().catch(() => {});
    }, 400);
  } catch (err) {
    console.error('answer failed', err);
  }
}

async function fireTrigger(id) {
  try {
    await apiPost(`/v1/triggers/${encodeURIComponent(id)}:fire`, {});
    await Promise.all([refreshTriggers(), refreshTasks(), refreshFeed()]);
  } catch (err) {
    console.error('fire failed', err);
  }
}

async function deleteTrigger(id) {
  try {
    await apiDelete(`/v1/triggers/${encodeURIComponent(id)}`);
    await refreshTriggers();
  } catch (err) {
    console.error('delete failed', err);
  }
}

async function agentAction(id, verb) {
  try {
    await apiPost(`/v1/agents/${encodeURIComponent(id)}:${verb}`, {});
    await refreshAgents();
  } catch (err) {
    console.error('agent action failed', err);
  }
}

function connectSSE() {
  if (state.sse) state.sse.close();
  const params = new URLSearchParams();
  if (state.lastEventSeq != null) params.set('after', String(state.lastEventSeq));
  if (TOKEN) params.set('token', TOKEN);
  const q = params.toString();
  const url = `${API}/v1/stream` + (q ? '?' + q : '');
  setLive('connecting');
  const es = new EventSource(url);
  state.sse = es;
  es.onopen = () => setLive('live');
  es.onerror = () => {
    setLive('offline');
    es.close();
    if (state.sse === es) state.sse = null;
    clearTimeout(state.reconnect);
    state.reconnect = setTimeout(connectSSE, 3000);
  };
  const onEvent = (e) => {
    const eventId = Number(e.lastEventId);
    if (Number.isFinite(eventId) && eventId > 0) state.lastEventSeq = eventId;
    try {
      const d = JSON.parse(e.data);
      if (d && typeof d.seq === 'number' && (state.lastFeedSeq == null || d.seq > state.lastFeedSeq)) {
        state.lastFeedSeq = d.seq;
      }
    } catch (_) { /* ignore */ }
    refreshFeed().catch(() => {});
    refreshAttention().catch(() => {});
    refreshTasks().catch(() => {});
  };
  for (const type of ['feed.item', 'entry.appended', 'attention.updated', 'task.updated', 'run.updated', 'input.updated']) {
    es.addEventListener(type, onEvent);
  }
}

function syncComposer() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, 200) + 'px';
  el.send.disabled = state.pending || !state.workspaceId || !el.input.value.trim();
}

// Only reachable from a real user action. init() never calls onSend, so no greeting.
async function onSend() {
  const text = el.input.value.trim();
  if (!text || state.pending || !state.workspaceId) return;
  const id = 'in_' + uuid();
  state.messages.set(id, {
    id, workspace: state.workspaceId, from: 'owner', text, cards: [], via: 'web',
    at: new Date().toISOString(),
  });
  el.input.value = '';
  state.pending = true;
  syncComposer();
  renderChat();
  try {
    const reply = await apiPost(`/v1/workspaces/${encodeURIComponent(state.workspaceId)}/chat`, { id, text });
    if (reply && reply.id != null) state.messages.set(reply.id, reply);
  } catch (err) {
    const eid = 'err_' + id;
    state.messages.set(eid, {
      id: eid, from: 'agt_error', text: 'Could not reach the coordinator: ' + err.message,
      cards: [], via: 'web', at: new Date().toISOString(),
    });
  } finally {
    state.pending = false;
    syncComposer();
    renderChat();
    refreshChat().catch(() => {});
    refreshFeed().catch(() => {});
  }
}

function wireComposer() {
  el.input.addEventListener('input', syncComposer);
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      onSend();
    }
  });
  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    onSend();
  });
  syncComposer();
}

function wireTaskForm() {
  el.taskForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const goal = el.taskGoal.value.trim();
    if (!goal) return;
    try {
      const task = await apiPost('/v1/tasks', {
        workspace: state.workspaceId,
        agent: state.workerAgent || undefined,
        role: 'role_worker',
        goal,
        input: el.taskInput.value.trim() || undefined,
      });
      el.taskGoal.value = '';
      el.taskInput.value = '';
      await Promise.all([refreshTasks(), refreshFeed(), refreshAttention()]);
      await selectTask(task.id);
    } catch (err) {
      console.error('create task failed', err);
    }
  });
}

function wireScheduleForm() {
  el.scheduleForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cron = el.scheduleCron.value.trim();
    const goal = el.scheduleGoal.value.trim();
    if (!cron || !goal) return;
    try {
      await apiPut(`/v1/triggers/trg_${uuid()}`, {
        workspace: state.workspaceId,
        kind: 'schedule',
        enabled: true,
        cron,
        tz: 'UTC',
        misfire: 'runOnce',
        overlap: 'skip',
        action: { kind: 'task', agent: state.workerAgent || undefined, role: 'role_worker', goal },
      });
      el.scheduleGoal.value = '';
      await refreshTriggers();
    } catch (err) {
      console.error('create schedule failed', err);
    }
  });
}

function wireTabs() {
  for (const btn of document.querySelectorAll('[data-tab]')) {
    btn.addEventListener('click', () => setTab(btn.getAttribute('data-tab')));
  }
}

async function init() {
  wireTabs();
  wireComposer();
  wireTaskForm();
  wireScheduleForm();
  setTab('feed');
  loadHealth().catch(() => setHealth('down'));
  try {
    const ws = await ensureWorkspace();
    state.workspaceId = ws.id;
    state.coordinator = ws.coordinator;
    el.wsName.textContent = ws.name || 'Workspace';
    syncComposer();
    await Promise.all([
      refreshChat(), refreshFeed(), refreshAttention(), refreshTasks(),
      refreshTriggers(), refreshAgents(), refreshRoles(),
    ]);
  } catch (err) {
    setHealth('down');
    console.error('obot init failed', err);
    return;
  }
  renderAll();
  connectSSE();
}

init();
