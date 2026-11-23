# obot desktop

An Electron shell that starts the local obot server and Studio, then opens the
Studio in a native window. The server is the same Bun process and SQLite ledger
used by the web console; the shell does not fork a second backend.

## Run

```sh
cd app/desktop
bun install
bun run start
```

Requirements: Bun on `PATH`, a built Studio (`bun run --cwd app/studio build`),
and the repository root as the working tree. If the app is launched from
elsewhere, set `OBOT_ROOT` to the repository root.

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `OBOT_ROOT` | repository root | Location of `app/server` and `app/studio` |
| `OBOT_PORT` | `8787` | Management API port |
| `OBOT_STUDIO_PORT` | `5174` | Studio port |
| `OBOT_DB` | Electron user data `obot.db` | SQLite ledger |
| `OBOT_RUNTIME` | `completion` | Runtime for tasks |
| `OBOT_BUN` | `bun` | Bun executable |

The window uses `contextIsolation: true`, `nodeIntegration: false` and
`sandbox: true`. External links open in the system browser. Closing the window
stops the child server and Studio processes.

## Packaging

`electron-builder` is not configured yet. The shell is intentionally thin: the
backend and Studio remain the product surfaces, and the desktop package only
provides process lifecycle and a window.
