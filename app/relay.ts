import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";

/**
 * Relay mode.
 *
 * A host behind NAT keeps an outbound WebSocket to this relay; a paired device
 * connects to the same room. The relay forwards frames byte for byte and does
 * nothing else: it parses no payload, keeps no message, writes no frame to disk
 * and logs no body. Everything it carries is already an AES-256-GCM sealed
 * frame whose sequence number is authenticated, so the relay cannot read,
 * reorder, replay or edit a message — only move it, or drop the connection.
 *
 * The room id is the capability: `r_<48 hex>` is unguessable and created by the
 * host. A second connection in the same role is refused, and a frame that
 * arrives before both peers exist is dropped instead of buffered, so a relay
 * restart can never replay old work.
 */
export type RelayRole = "server" | "device";

export interface RelaySnapshot {
  /** Room ids and roles only. Payloads and sizes never leave the counters. */
  rooms: Array<{ room: string; roles: RelayRole[]; frames: number; bytes: number }>;
  refused: number;
  dropped: number;
}

export interface RelayOptions {
  port?: number;
  hostname?: string;
  /** Largest frame accepted, in bytes. Sealed chat frames are far smaller. */
  maxFrameBytes?: number;
}

export interface RelayHandle {
  server: Server<PeerData>;
  port: number;
  snapshot(): RelaySnapshot;
  stop(): void;
}

interface PeerData {
  room: string;
  role: RelayRole;
}

const ROOM = /^r_[a-f0-9]{32,64}$/;
const DEFAULT_MAX_FRAME = 1_048_576;

/** An unguessable room id. The host creates one per device connection. */
export function newRelayRoom(): string {
  return `r_${randomBytes(24).toString("hex")}`;
}

export function startRelay(options: RelayOptions = {}): RelayHandle {
  const maxFrame = options.maxFrameBytes ?? DEFAULT_MAX_FRAME;
  const peers = new Map<string, Map<RelayRole, ServerWebSocket<PeerData>>>();
  const counters = new Map<string, { frames: number; bytes: number }>();
  let refused = 0;
  let dropped = 0;

  const leave = (ws: ServerWebSocket<PeerData>): void => {
    const room = peers.get(ws.data.room);
    if (!room) return;
    if (room.get(ws.data.role) === ws) room.delete(ws.data.role);
    if (room.size === 0) {
      peers.delete(ws.data.room);
      counters.delete(ws.data.room);
    }
  };

  const server = Bun.serve<PeerData, never>({
    port: options.port ?? Number(process.env.OBOT_RELAY_PORT ?? 8788),
    hostname: options.hostname ?? process.env.OBOT_RELAY_HOST ?? "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ status: "ok", service: "obot-relay" });
      }
      if (url.pathname !== "/relay") return new Response("not found", { status: 404 });
      const room = url.searchParams.get("room") ?? "";
      const role = url.searchParams.get("role");
      if (!ROOM.test(room) || (role !== "server" && role !== "device")) {
        refused++;
        return new Response("bad room or role", { status: 400 });
      }
      if (peers.get(room)?.has(role)) {
        refused++;
        return new Response("room role already connected", { status: 409 });
      }
      if (srv.upgrade(req, { data: { room, role } })) return undefined;
      return new Response("expected a WebSocket upgrade", { status: 426 });
    },
    websocket: {
      open(ws) {
        let room = peers.get(ws.data.room);
        if (!room) {
          room = new Map();
          peers.set(ws.data.room, room);
          counters.set(ws.data.room, { frames: 0, bytes: 0 });
        }
        room.set(ws.data.role, ws);
      },
      message(ws, raw) {
        const size = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
        if (size > maxFrame) {
          ws.close(1009, "frame too large");
          return;
        }
        const room = peers.get(ws.data.room);
        const peer = room?.get(ws.data.role === "server" ? "device" : "server");
        if (!peer) {
          // No buffering: a frame for an absent peer is gone, not replayed later.
          dropped++;
          return;
        }
        const counter = counters.get(ws.data.room);
        if (counter) {
          counter.frames++;
          counter.bytes += size;
        }
        peer.send(raw);
      },
      close(ws) {
        leave(ws);
      },
    },
  });

  return {
    server,
    port: server.port!,
    snapshot: () => ({
      rooms: Array.from(peers, ([room, roles]) => ({
        room,
        roles: Array.from(roles.keys()),
        ...(counters.get(room) ?? { frames: 0, bytes: 0 }),
      })),
      refused,
      dropped,
    }),
    stop: () => {
      for (const room of peers.values()) {
        for (const ws of room.values()) ws.close(1001, "relay stopping");
      }
      peers.clear();
      counters.clear();
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const relay = startRelay();
  console.log(`[obot] relay ws://${relay.server.hostname}:${relay.port}/relay (ciphertext only)`);
}
