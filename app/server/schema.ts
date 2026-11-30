import type { Database } from "bun:sqlite";

/**
 * Versioned SQLite migrations. The ledger is the truth: every table here is durable state
 * that survives a process restart. Adapters (SQLite, ACP, CLI, LiteLLM, SSE) sit outside.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "base-ledger-and-events",
    sql: `
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        coordinator TEXT NOT NULL,
        router TEXT NOT NULL,
        max_concurrent_runs INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        text TEXT NOT NULL,
        cards TEXT NOT NULL DEFAULT '[]',
        via TEXT NOT NULL DEFAULT 'web',
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entries_workspace_seq ON entries(workspace, seq);
      -- Generic durable command idempotency. A claim is written before any side effect;
      -- completion records the result atomically with the effect itself.
      CREATE TABLE IF NOT EXISTS commands (
        key TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        result_id TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Durable event sequence / outbox. SSE ids are these seqs.
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        workspace TEXT,
        payload TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "ambient-core",
    sql: `
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        name TEXT NOT NULL,
        soul TEXT NOT NULL,
        soul_version INTEGER NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        instructions_version INTEGER NOT NULL,
        runtime TEXT NOT NULL,
        context TEXT NOT NULL,
        session TEXT NOT NULL,
        executes INTEGER NOT NULL,
        may TEXT NOT NULL,
        dispositions TEXT NOT NULL,
        tools TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        agent TEXT NOT NULL,
        role TEXT NOT NULL,
        goal TEXT NOT NULL,
        parent TEXT,
        state TEXT NOT NULL,
        priority TEXT NOT NULL,
        visibility TEXT NOT NULL,
        mandate TEXT NOT NULL,
        subscriptions TEXT NOT NULL,
        worktree TEXT,
        env TEXT NOT NULL,
        contracts TEXT NOT NULL,
        checkpoint TEXT,
        followed INTEGER NOT NULL,
        tainted INTEGER NOT NULL,
        usage TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state, workspace);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        session_ref TEXT NOT NULL,
        reason TEXT NOT NULL,
        lease_holder TEXT NOT NULL,
        fence INTEGER NOT NULL,
        lease_expires_at TEXT NOT NULL,
        state TEXT NOT NULL,
        brief TEXT,
        disposition TEXT,
        attempt INTEGER NOT NULL,
        usage TEXT,
        last_activity_at TEXT,
        inputs TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      -- At most one live run per task. The supervisor also checks this before leasing.
      CREATE UNIQUE INDEX IF NOT EXISTS runs_one_live_per_task ON runs(task) WHERE state != 'ended';
      CREATE INDEX IF NOT EXISTS runs_task ON runs(task, started_at);
      CREATE TABLE IF NOT EXISTS sessions (
        ref TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        runner TEXT NOT NULL,
        acp_session_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        origin TEXT NOT NULL,
        warm_until TEXT,
        closed_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_task ON sessions(task);
      CREATE TABLE IF NOT EXISTS inputs (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        text TEXT NOT NULL,
        delivery TEXT NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        position INTEGER NOT NULL,
        claimed_by TEXT,
        redelivered INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inputs_task_state ON inputs(task, state, position);
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL,
        credential TEXT NOT NULL,
        config TEXT NOT NULL,
        allow_list TEXT NOT NULL,
        bots TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        spec TEXT NOT NULL,
        next_fire_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS triggers_due ON triggers(kind, enabled, next_fire_at);
      CREATE TABLE IF NOT EXISTS firings (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        scheduled_for TEXT,
        fired_at TEXT NOT NULL,
        catch_up INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        task TEXT,
        detail TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(trigger, scheduled_for)
      );
      CREATE INDEX IF NOT EXISTS firings_trigger ON firings(trigger, fired_at);
      CREATE TABLE IF NOT EXISTS attention (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        task TEXT NOT NULL,
        kind TEXT NOT NULL,
        question TEXT NOT NULL,
        options TEXT NOT NULL,
        links TEXT NOT NULL,
        urgency TEXT NOT NULL,
        state TEXT NOT NULL,
        answer TEXT,
        action TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attention_open ON attention(workspace, state, created_at);
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        scope TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        version INTEGER NOT NULL,
        text TEXT NOT NULL,
        cites TEXT NOT NULL,
        status TEXT NOT NULL,
        written_by TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        class TEXT NOT NULL,
        target TEXT NOT NULL,
        scope TEXT NOT NULL,
        allow_tainted INTEGER NOT NULL,
        granted_by TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        run TEXT NOT NULL,
        task TEXT NOT NULL,
        agent TEXT NOT NULL,
        class TEXT NOT NULL,
        target TEXT NOT NULL,
        payload TEXT NOT NULL,
        authorization TEXT NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        attention TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_dispositions (
        envelope TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        entry TEXT NOT NULL,
        outcome TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: "session-transcripts",
    sql: `
      CREATE TABLE IF NOT EXISTS transcripts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_ref TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS transcripts_session ON transcripts(session_ref, seq);
    `,
  },
  {
    version: 4,
    name: "feed-projection",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace TEXT NOT NULL,
        agent TEXT NOT NULL,
        task TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        cards TEXT NOT NULL,
        urgency TEXT NOT NULL,
        entry TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS feed_items_workspace ON feed_items(workspace, seq);
    `,
  },
  {
    version: 5,
    name: "ahp-turn-ids",
    sql: `
      -- AHP clients choose turn ids. Persist the mapping so snapshots and replay
      -- return the same turn id the client dispatched.
      CREATE TABLE IF NOT EXISTS ahp_turns (
        input_id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ahp_turns_workspace ON ahp_turns(workspace);
    `,
  },
  {
    version: 6,
    name: "ahp-action-sequence",
    sql: `
      -- AHP actions need their own durable, unique server sequence. One ledger
      -- event can project to several actions (e.g. a reply part + turn complete);
      -- sharing the ledger seq would let lastSeenServerSeq skip the second action.
      CREATE TABLE IF NOT EXISTS ahp_actions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ledger_seq INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        origin TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ahp_actions_event ON ahp_actions(ledger_seq, ordinal);
      CREATE INDEX IF NOT EXISTS ahp_actions_channel ON ahp_actions(channel, seq);
    `,
  },
  {
    version: 7,
    name: "agent-event-subscriptions-and-room",
    sql: `
      -- Event subscriptions are agent configuration, evaluated before model routing.
      ALTER TABLE agents ADD COLUMN subscriptions TEXT NOT NULL DEFAULT '[]';
      -- Room participation: @handles, auto-join, per-agent capacity and spawn-on-capacity.
      ALTER TABLE agents ADD COLUMN chat TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 8,
    name: "agent-manifest-and-hierarchy",
    sql: `
      -- One primary agent owns a workspace; siblings have no parent; children point at
      -- the sibling that owns them. The tree is derived, never stored twice.
      ALTER TABLE agents ADD COLUMN parent TEXT;
      -- Skill bundles and MCP/tool plugins injected into every session of the agent.
      ALTER TABLE agents ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN plugins TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 9,
    name: "agent-profile-surfaces",
    sql: `
      -- A user-generated A2UI surface pinned to one bot's profile. The default profile
      -- is rendered by the Studio; this row overrides it after deployment.
      CREATE TABLE IF NOT EXISTS agent_surfaces (
        agent TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        messages TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 10,
    name: "explicit-rooms-and-dms",
    sql: `
      -- Rooms are explicit: a bot is a member only when added. A DM is a room with
      -- one agent. Existing chat history moves to a per-workspace Lobby.
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        lead TEXT NOT NULL,
        members TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rooms_workspace ON rooms(workspace);
      ALTER TABLE entries ADD COLUMN room TEXT;
      -- Preserve the previous shared room as the Lobby for existing workspaces.
      -- New workspaces start with the coordinator only.
      INSERT INTO rooms (id, workspace, name, kind, lead, members, created_at, updated_at)
        SELECT 'room_lobby_' || substr(id, 4), id, 'Lobby', 'room', coordinator,
               (SELECT json_group_array(id) FROM agents WHERE workspace = workspaces.id AND state = 'active'),
               created_at, created_at
        FROM workspaces;
      UPDATE entries SET room = 'room_lobby_' || substr(workspace, 4) WHERE room IS NULL;
      CREATE INDEX IF NOT EXISTS entries_room_seq ON entries(room, seq);
    `,
  },
  {
    version: 11,
    name: "entry-scope-and-evidence",
    sql: `
      -- Observations and decisions carry a typed scope so a completion contract can
      -- be verified against durable evidence instead of an agent's claim.
      ALTER TABLE entries ADD COLUMN scope TEXT;
      ALTER TABLE entries ADD COLUMN threads TEXT;
      ALTER TABLE entries ADD COLUMN refs TEXT;
    `,
  },
  {
    version: 12,
    name: "memory-injection-and-consolidation",
    sql: `
      -- A reply records which notes and entries were injected into its turn.
      ALTER TABLE entries ADD COLUMN memory TEXT;
      -- Notes belong to a workspace; the scope narrows them further.
      ALTER TABLE notes ADD COLUMN workspace TEXT;
      UPDATE notes SET workspace = (SELECT id FROM workspaces LIMIT 1) WHERE workspace IS NULL;
      -- Note history is append-only; the notes row is the current version.
      CREATE TABLE IF NOT EXISTS note_versions (
        note TEXT NOT NULL,
        version INTEGER NOT NULL,
        path TEXT NOT NULL,
        scope TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        text TEXT NOT NULL,
        cites TEXT NOT NULL,
        status TEXT NOT NULL,
        written_by TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (note, version)
      );
      -- A staged memory rebuild. Adoption applies the diff only when the live
      -- notes digest still matches the base digest.
      CREATE TABLE IF NOT EXISTS consolidations (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        scope TEXT NOT NULL,
        base_digest TEXT NOT NULL,
        window_json TEXT NOT NULL,
        state TEXT NOT NULL,
        upserts TEXT NOT NULL,
        drops TEXT NOT NULL,
        violations TEXT NOT NULL,
        trigger TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS consolidations_workspace ON consolidations(workspace, created_at);
      CREATE INDEX IF NOT EXISTS note_versions_note ON note_versions(note, version);
    `,
  },
  {
    version: 13,
    name: "owner-and-runner-tokens",
    sql: `
      -- Owner and runner tokens. Only the SHA-256 hash is stored; the secret is
      -- returned once at creation.
      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        scopes TEXT NOT NULL,
        workspaces TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS tokens_hash ON tokens(secret_hash);
    `,
  },
  {
    version: 14,
    name: "workspace-exports",
    sql: `
      -- Portable workspace snapshots. The payload is the exported JSON; only the
      -- hash and metadata are indexed.
      CREATE TABLE IF NOT EXISTS exports (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        include TEXT NOT NULL,
        state TEXT NOT NULL,
        payload TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS exports_workspace ON exports(workspace, created_at);
    `,
  },
  {
    version: 15,
    name: "remote-sessions-and-runners",
    sql: `
      -- Durable external session locators for inference providers (e.g. remote ACP pods)
      -- so restarts and sleep reconnect instead of depending on in-memory session state.
      CREATE TABLE IF NOT EXISTS provider_sessions (
        key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        runner TEXT NOT NULL,
        external_id TEXT NOT NULL,
        endpoint TEXT,
        updated_at TEXT NOT NULL
      );

      -- Discovered or registered remote runners persisted locally for offline visibility.
      CREATE TABLE IF NOT EXISTS runners (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        endpoint TEXT,
        max_concurrent_sessions INTEGER NOT NULL,
        state TEXT NOT NULL,
        runtimes TEXT NOT NULL,
        last_seen_at TEXT
      );
    `,
  },
  {
    version: 16,
    name: "channel-links",
    sql: `
      -- One-time codes bind an external identity (e.g. a Slack user) to a
      -- workspace. A claimed, unexpired link is the only way a channel message
      -- becomes a room turn.
      CREATE TABLE IF NOT EXISTS channel_links (
        code TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        system TEXT NOT NULL,
        agent TEXT,
        handle TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        claimed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS channel_links_identity ON channel_links(system, handle, claimed_at);
      CREATE INDEX IF NOT EXISTS channel_links_workspace ON channel_links(workspace, created_at);
    `,
  },
  {
    version: 17,
    name: "generic-source-plugins",
    sql: `
      -- A source is identified by the plugin that produces its context; the core
      -- no longer owns a closed set of integration kinds. Channel links follow the
      -- same rule: the plugin id replaces the hardcoded system name.
      ALTER TABLE sources RENAME COLUMN kind TO plugin;
      ALTER TABLE channel_links RENAME COLUMN system TO plugin;
      UPDATE entries SET via = 'channel:slack' WHERE via = 'slack-dm';
    `,
  },
  {
    version: 18,
    name: "device-pairing",
    sql: `
      -- The server's long-term X25519 identity, used to authenticate pairing.
      CREATE TABLE IF NOT EXISTS server_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- One-time QR codes. Only a hash is stored; a code is single-use.
      CREATE TABLE IF NOT EXISTS pairing_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      -- Paired devices keep a public key, a derived-key hash and a token hash.
      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS paired_devices_token ON paired_devices(token_hash);
    `,
  },
  {
    version: 19,
    name: "sealed-device-transport",
    sql: `
      -- The HKDF salt for a device key is the hash of the one-time pairing code.
      -- Storing it (never the code) lets the server re-derive the same AES key
      -- from its identity key and the device public key for sealed frames.
      -- Devices paired before this migration have no salt and must re-pair.
      ALTER TABLE paired_devices ADD COLUMN key_salt TEXT;
    `,
  },
  {
    version: 20,
    name: "encrypted-credentials",
    sql: `
      -- Secrets are sealed with AES-256-GCM before they reach SQLite; only the
      -- fingerprint and metadata are queryable. The key never lives in this file:
      -- it comes from OBOT_VAULT_KEY or a 0600 keyfile beside the database.
      CREATE TABLE IF NOT EXISTS credentials (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        agent TEXT,
        fingerprint TEXT NOT NULL,
        sealed TEXT NOT NULL,
        created_at TEXT NOT NULL,
        rotated_at TEXT
      );
    `,
  },
  {
    version: 21,
    name: "budget-spend",
    sql: `
      -- A workspace budget is optional; null means no limit.
      ALTER TABLE workspaces ADD COLUMN budget TEXT;
      -- Spend is a monthly total per workspace so a budget can be enforced
      -- without summing every run, and so chat turns (which have no run row)
      -- count toward the same limit.
      CREATE TABLE IF NOT EXISTS spend (
        workspace TEXT NOT NULL,
        period TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace, period)
      );
    `,
  },
  {
    version: 22,
    name: "outbox-webhooks",
    sql: `
      -- Every published server event fans out to registered webhooks. The row is
      -- written first, so a crash mid-delivery leaves a retryable record rather
      -- than a lost notification.
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events TEXT NOT NULL,
        secret TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        webhook TEXT NOT NULL,
        url TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (state, next_attempt_at);
      -- Owner preferences that are not per-resource, such as notification channels.
      CREATE TABLE IF NOT EXISTS prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 23,
    name: "idempotency-keys",
    sql: `
      -- One row per (principal, Idempotency-Key). The stored response is
      -- replayed verbatim, so a retried write cannot run twice.
      CREATE TABLE IF NOT EXISTS idempotency (
        principal TEXT NOT NULL,
        key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (principal, key)
      );
      CREATE INDEX IF NOT EXISTS idempotency_at ON idempotency (at);
    `,
  },
  {
    version: 24,
    name: "run-bound-agent-tokens",
    sql: `
      -- An agent token is bound to one (run, fence). Every tool call re-checks
      -- the binding, so a token from an ended or superseded run is inert.
      ALTER TABLE tokens ADD COLUMN run TEXT;
      ALTER TABLE tokens ADD COLUMN fence INTEGER;
      -- The disposition an agent reported through the report tool. The
      -- supervisor reads it when the turn completes instead of parsing text.
      CREATE TABLE IF NOT EXISTS run_reports (
        run TEXT PRIMARY KEY,
        fence INTEGER NOT NULL,
        disposition TEXT NOT NULL,
        summary TEXT NOT NULL,
        at TEXT NOT NULL
      );
      -- A durable channel reply. The tool records the intent; a channel
      -- adapter drains pending rows. Nothing here is sent by the core.
      CREATE TABLE IF NOT EXISTS replies (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        plugin TEXT NOT NULL,
        address TEXT NOT NULL,
        thread TEXT,
        purpose TEXT NOT NULL,
        text TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        ref TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS replies_pending ON replies (state, created_at);
    `,
  },
  {
    version: 25,
    name: "views-knowledge-templates-policies-config",
    sql: `
      -- Saved home-screen views; the filter is a CEL expression over a feed item.
      CREATE TABLE IF NOT EXISTS views (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        title TEXT NOT NULL,
        filter TEXT NOT NULL,
        layout TEXT NOT NULL,
        pinned_cards TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS views_workspace ON views (workspace, updated_at);
      -- Read-only attachments by reference. obot stores the pointer, not the bytes.
      CREATE TABLE IF NOT EXISTS knowledge (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        scope TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- A reusable task tree with approval gates.
      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        steps TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- A prose policy the router may consult. Promotion to auto is explicit.
      CREATE TABLE IF NOT EXISTS policies (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        text TEXT NOT NULL,
        mode TEXT NOT NULL,
        action TEXT NOT NULL,
        stats TEXT NOT NULL,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- A would-act decision recorded while a policy is in observe mode.
      CREATE TABLE IF NOT EXISTS policy_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        policy TEXT NOT NULL,
        entry TEXT NOT NULL,
        decision TEXT NOT NULL,
        label TEXT,
        note TEXT,
        at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS policy_observation ON policy_observations (policy, entry);
      -- Git- or directory-backed configuration activations. The previous active
      -- revision stays active when a new one fails validation.
      CREATE TABLE IF NOT EXISTS config_revisions (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        revision_commit TEXT NOT NULL,
        state TEXT NOT NULL,
        errors TEXT NOT NULL,
        activated_at TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 26,
    name: "template-step-tasks",
    sql: `
      -- A task created from a template step remembers which step it is, so the
      -- next step can be released when the gate is answered or the step is done.
      ALTER TABLE tasks ADD COLUMN template TEXT;
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent);
    `,
  },
  {
    version: 27,
    name: "hosted-identity",
    sql: `
      -- People who proved an identity through the configured OIDC provider.
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS users_identity ON users(issuer, subject);
      CREATE INDEX IF NOT EXISTS users_email ON users(email);

      -- An organization shares a set of workspaces between members.
      CREATE TABLE IF NOT EXISTS orgs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS org_members (
        org TEXT NOT NULL,
        user TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (org, user)
      );
      CREATE TABLE IF NOT EXISTS org_workspaces (
        org TEXT NOT NULL,
        workspace TEXT NOT NULL,
        PRIMARY KEY (org, workspace)
      );
      -- One workspace belongs to at most one organization.
      CREATE UNIQUE INDEX IF NOT EXISTS org_workspace_owner ON org_workspaces(workspace);
      -- One-use invitations. Only the hash of the secret is stored.
      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        accepted_at TEXT,
        accepted_by TEXT
      );
      CREATE INDEX IF NOT EXISTS invitations_org ON invitations(org);
      -- A browser or device session: the secret hashes to a row, and scopes
      -- follow the member's current role rather than a snapshot.
      CREATE TABLE IF NOT EXISTS login_sessions (
        id TEXT PRIMARY KEY,
        user TEXT NOT NULL,
        org TEXT,
        secret_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        expires_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS login_sessions_hash ON login_sessions(secret_hash);
    `,
  },
];

export function migrate(db: Database): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);`);
  const applied = new Set(
    (db.query("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map((r) => r.version),
  );
  const ran: number[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
    })();
    ran.push(migration.version);
  }
  return ran;
}
