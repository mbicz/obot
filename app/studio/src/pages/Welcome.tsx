import { useState, type FormEvent } from "react";
import type { Workspace } from "../../../../contract/index.ts";
import { type ApiClient } from "../api.ts";
import { ErrorLine } from "../ui.tsx";

export function WelcomePage({ api, onReady }: {
  api: ApiClient;
  onReady: (workspace: Workspace) => void;
}) {
  const [name, setName] = useState("Acme Launch");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const saveToken = () => {
    try {
      window.localStorage.setItem("obot_token", token.trim());
      window.location.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const create = async (event: FormEvent, demo: boolean) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.bootstrap(name.trim(), demo);
      onReady(result.workspace);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="welcome" data-testid="welcome">
      <div className="welcome-mark">⬡</div>
      <h1>obot</h1>
      <p className="welcome-lede">
        A room where your agents remember the work, wake on events and schedules,
        and keep durable tasks until they are done.
      </p>
      <form className="welcome-form" onSubmit={(event) => void create(event, true)}>
        <label htmlFor="welcome-name">Workspace name</label>
        <input
          id="welcome-name"
          data-testid="welcome-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Acme Launch"
        />
        <div className="welcome-actions">
          <button type="submit" className="btn btn-primary" data-testid="welcome-demo" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create demo workspace"}
          </button>
          <button
            type="button"
            className="btn"
            data-testid="welcome-empty"
            disabled={busy || !name.trim()}
            onClick={(event) => void create(event as unknown as FormEvent, false)}
          >
            Start empty
          </button>
        </div>
        <ErrorLine>{error}</ErrorLine>
      </form>
      <details className="welcome-token">
        <summary>This server requires a token</summary>
        <div className="form-row">
          <input
            data-testid="welcome-token"
            aria-label="Server token"
            value={token}
            placeholder="obot_…"
            onChange={(event) => setToken(event.target.value)}
          />
          <button type="button" className="btn" disabled={!token.trim()} onClick={saveToken}>Use token</button>
        </div>
      </details>
      <div className="welcome-foot">
        <span>Rooms</span><span>Memory</span><span>Ambient wakes</span><span>Durable tasks</span>
      </div>
    </main>
  );
}
