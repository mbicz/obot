/**
 * Saved server profiles. The Studio can run against a server on another host:
 * a LAN address, a DNS name behind a tunnel, or a zero-trust overlay address.
 * A profile is just a base URL plus an optional bearer token; no discovery or
 * data lives here.
 */
export interface ServerProfile {
  id: string;
  name: string;
  api: string;
  ahp?: string;
  token?: string;
}

export interface ServerStore {
  active?: string;
  profiles: ServerProfile[];
}

const KEY = "obot_servers";

export function normalizeApi(input: string): string | undefined {
  const value = input.trim().replace(/\/+$/, "");
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function emptyStore(): ServerStore {
  return { profiles: [] };
}

export function addServer(store: ServerStore, profile: ServerProfile): ServerStore {
  return { ...store, profiles: [...store.profiles.filter((entry) => entry.id !== profile.id), profile] };
}

export function removeServer(store: ServerStore, id: string): ServerStore {
  const profiles = store.profiles.filter((entry) => entry.id !== id);
  return { profiles, ...(store.active && store.active !== id ? { active: store.active } : {}) };
}

export function setActive(store: ServerStore, id: string): ServerStore {
  return store.profiles.some((entry) => entry.id === id) ? { ...store, active: id } : store;
}

export function activeProfile(store: ServerStore): ServerProfile | undefined {
  return store.profiles.find((entry) => entry.id === store.active);
}

export function loadServerStore(): ServerStore {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as Partial<ServerStore>;
    return {
      ...(typeof parsed.active === "string" ? { active: parsed.active } : {}),
      profiles: Array.isArray(parsed.profiles)
        ? parsed.profiles.filter((entry): entry is ServerProfile =>
          Boolean(entry) && typeof entry.id === "string" && typeof entry.name === "string" && typeof entry.api === "string")
        : [],
    };
  } catch {
    return emptyStore();
  }
}

export function saveServerStore(store: ServerStore): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // Storage can be unavailable; the in-memory profile still works for this page.
  }
}
