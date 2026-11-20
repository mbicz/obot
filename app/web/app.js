// obot web client — plain ES module, no dependencies, no build step.
// Talks only to the /v1 API described by the backend contract.

const qs = new URLSearchParams(location.search);
const API = (qs.get('api') || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = qs.get('token') || null;

// Data shape first: every external collection is normalized into a Map keyed by
// its stable identity so re-fetches and SSE events dedupe by construction.
const state = {
  workspaceId: null,
  messages: new Map(), // id -> ChatMessage (insertion order == conversation order)
  feed: new Map(), // seq -> FeedItem
  pending: false,
  lastFeedSeq: null,
  sse: null,
  reconnect: null,
};

const msgNodes = new Map(); // id -> rendered DOM node (mirrors state.messages)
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
  thread: document.getElementById('thread'),
  empty: document.getElementById('empty'),
  composer: document.getElementById('composer'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
};

function authHeaders() {
  return TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
}

async function apiGet(path) {
  const r = await fetch(`${API}${path}`, { headers: authHeaders() });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

async function apiPost(path, body) {
  const r = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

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

// Untrusted text never reaches innerHTML: build only text nodes and inline
// elements, all populated via textContent. Newlines survive via CSS pre-wrap.
function appendMarkdown(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let m;
  const src = String(text == null ? '' : text);
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.charAt(0) === '`') {
      const code = document.createElement('code');
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    }
    last = re.lastIndex;
  }
  if (last < src.length) parent.appendChild(document.createTextNode(src.slice(last)));
}

function buildMessage(m) {
  const wrap = document.createElement('div');
  const isOwner = m.from === 'owner';
  wrap.className = 'msg ' + (isOwner ? 'msg-owner' : 'msg-bot');

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const who = document.createElement('span');
  who.className = 'msg-who';
  who.textContent = isOwner ? 'You' : 'Coordinator';
  const time = document.createElement('time');
  time.className = 'msg-time';
  if (m.at) time.dateTime = m.at;
  time.textContent = fmtTime(m.at);
  meta.append(who, time);

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const body = document.createElement('div');
  body.className = 'bubble-text';
  appendMarkdown(body, m.text);
  bubble.appendChild(body);

  for (const c of (Array.isArray(m.cards) ? m.cards : [])) {
    if (c && c.kind === 'markdown') {
      const card = document.createElement('div');
      card.className = 'card';
      appendMarkdown(card, c.text);
      bubble.appendChild(card);
    }
  }

  wrap.append(meta, bubble);
  return wrap;
}

function buildTyping() {
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-bot typing';
  wrap.setAttribute('aria-label', 'Coordinator is thinking');
  const bubble = document.createElement('div');
  bubble.className = 'bubble typing-bubble';
  for (let i = 0; i < 3; i++) {
    const dot = document.createElement('i');
    dot.className = 'dot';
    bubble.appendChild(dot);
  }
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
      const node = buildMessage(m);
      msgNodes.set(m.id, node);
      el.thread.appendChild(node);
    }
  }
  if (state.pending) {
    if (!typingNode) typingNode = buildTyping();
    el.thread.appendChild(typingNode); // appendChild moves it back to the bottom
  } else if (typingNode) {
    typingNode.remove();
    typingNode = null;
  }
  scrollToBottom();
}

function renderFeed() {
  const items = [...state.feed.values()].sort((a, b) => b.seq - a.seq).slice(0, 50);
  const list = el.feed;
  list.replaceChildren();
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'feed-empty';
    li.textContent = 'No activity yet.';
    list.appendChild(li);
    return;
  }
  for (const it of items) {
    const li = document.createElement('li');
    li.className = 'feed-item feed-' + (it.kind || 'said');
    const top = document.createElement('div');
    top.className = 'feed-item-top';
    const kind = document.createElement('span');
    kind.className = 'feed-kind';
    kind.textContent = String(it.kind || 'said').toUpperCase();
    const t = document.createElement('time');
    t.className = 'feed-time';
    t.textContent = fmtTime(it.at);
    top.append(kind, t);
    const text = document.createElement('div');
    text.className = 'feed-text';
    text.textContent = String(it.text == null ? '' : it.text);
    li.append(top, text);
    list.appendChild(li);
  }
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
  // Only create a workspace when the backend has none. Never a chat POST.
  return apiPost('/v1/workspaces', { name: 'Personal', kind: 'app' });
}

async function refreshChat() {
  const r = await apiGet(`/v1/workspaces/${encodeURIComponent(state.workspaceId)}/chat`);
  for (const m of (Array.isArray(r.data) ? r.data : [])) {
    if (m && m.id != null) state.messages.set(m.id, m); // dedupe by message id
  }
  renderChat();
}

async function refreshFeed() {
  const r = await apiGet('/v1/feed');
  for (const it of (Array.isArray(r.data) ? r.data : [])) {
    if (it && it.seq != null) {
      state.feed.set(it.seq, it); // dedupe by feed seq
      if (state.lastFeedSeq == null || it.seq > state.lastFeedSeq) state.lastFeedSeq = it.seq;
    }
  }
  renderFeed();
}

function connectSSE() {
  if (state.sse) state.sse.close();
  const params = new URLSearchParams();
  if (state.lastFeedSeq != null) params.set('after', String(state.lastFeedSeq));
  // EventSource cannot set Authorization headers; pass the token as a query
  // parameter as best effort (all fetch() calls above use the Bearer header).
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
    state.reconnect = setTimeout(connectSSE, 3000); // reconnect with fresher ?after=
  };
  const onEvent = (e) => {
    try {
      const d = JSON.parse(e.data);
      if (d && typeof d.seq === 'number' && (state.lastFeedSeq == null || d.seq > state.lastFeedSeq)) {
        state.lastFeedSeq = d.seq;
      }
    } catch (_) { /* entry.appended may carry a different shape */ }
    refreshChat().catch(() => {});
    refreshFeed().catch(() => {});
  };
  es.addEventListener('feed.item', onEvent);
  es.addEventListener('entry.appended', onEvent);
}

function syncComposer() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, 200) + 'px';
  el.send.disabled = state.pending || !state.workspaceId || !el.input.value.trim();
}

// Only reachable from a real user action (form submit / Enter key).
// init() never calls onSend, so the app never sends a greeting on page load.
async function onSend() {
  const text = el.input.value.trim();
  if (!text || state.pending || !state.workspaceId) return;
  const id = 'in_' + uuid();

  state.messages.set(id, {
    id,
    workspace: state.workspaceId,
    from: 'owner',
    text,
    cards: [],
    via: 'web',
    at: new Date().toISOString(),
  });
  el.input.value = '';
  state.pending = true;
  syncComposer();
  renderChat();

  try {
    const reply = await apiPost(
      `/v1/workspaces/${encodeURIComponent(state.workspaceId)}/chat`,
      { id, text },
    );
    if (reply && reply.id != null) state.messages.set(reply.id, reply);
  } catch (err) {
    const eid = 'err_' + id;
    state.messages.set(eid, {
      id: eid,
      from: 'agt_error',
      text: 'Could not reach the coordinator: ' + err.message,
      cards: [],
      via: 'web',
      at: new Date().toISOString(),
    });
  } finally {
    state.pending = false;
    syncComposer();
    renderChat();
    // Reconcile with the server, even when SSE is offline.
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

async function init() {
  wireComposer();
  loadHealth().catch(() => setHealth('down'));
  try {
    const ws = await ensureWorkspace();
    state.workspaceId = ws.id;
    el.wsName.textContent = ws.name || 'Workspace';
    el.paneTitle.textContent = 'Coordinator';
    syncComposer();
    await Promise.all([refreshChat(), refreshFeed()]);
  } catch (err) {
    setHealth('down');
    console.error('obot init failed', err);
    return;
  }
  connectSSE();
}

init();
