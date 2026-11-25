import type { Config } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import { newId } from "./ledger.ts";
import type { MemoryService } from "./memory.ts";
import type { RoomId, Scope, WorkspaceId } from "../../contract/index.ts";

/**
 * Leisure search over a Reserve California-shaped catalog.
 *
 * The adapter is intentionally local and deterministic: the demo must work
 * offline, and a live scrape would be a brittle dependency. Results are labelled
 * as a demo catalog, never as live availability.
 */
export interface CampsiteHit {
  name: string;
  area: string;
  distanceMi: number;
  maxRvFt: number;
  hookups: boolean;
  url: string;
}

interface Campground extends Omit<CampsiteHit, "distanceMi"> {
  lat: number;
  lon: number;
}

const ZIP_CENTROIDS: Record<string, { city: string; lat: number; lon: number }> = {
  "94901": { city: "San Rafael, CA", lat: 37.9735, lon: -122.5311 },
  "94103": { city: "San Francisco, CA", lat: 37.7726, lon: -122.4098 },
  "94601": { city: "Oakland, CA", lat: 37.7806, lon: -122.2165 },
  "95112": { city: "San Jose, CA", lat: 37.3394, lon: -121.895 },
  "95814": { city: "Sacramento, CA", lat: 38.5816, lon: -121.4944 },
  "93940": { city: "Monterey, CA", lat: 36.6002, lon: -121.8947 },
  "93101": { city: "Santa Barbara, CA", lat: 34.4208, lon: -119.6982 },
};

const RESERVE_CA = "https://www.reservecalifornia.com";

const CATALOG: Campground[] = [
  { name: "China Camp State Park", area: "San Rafael", lat: 38.0066, lon: -122.4989, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/china-camp` },
  { name: "Samuel P. Taylor State Park", area: "Lagunitas", lat: 38.0194, lon: -122.7289, maxRvFt: 27, hookups: false, url: `${RESERVE_CA}/campground/samuel-p-taylor` },
  { name: "Doran Regional Park", area: "Bodega Bay", lat: 38.3166, lon: -123.05, maxRvFt: 31, hookups: true, url: `${RESERVE_CA}/campground/doran` },
  { name: "Bothe-Napa Valley State Park", area: "Calistoga", lat: 38.5666, lon: -122.5833, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/bothe-napa` },
  { name: "Salt Point State Park", area: "Jenner", lat: 38.5666, lon: -123.3333, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/salt-point` },
  { name: "Half Moon Bay State Beach", area: "Half Moon Bay", lat: 37.4666, lon: -122.4333, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/half-moon-bay` },
  { name: "New Brighton State Beach", area: "Capitola", lat: 36.9833, lon: -121.9333, maxRvFt: 24, hookups: true, url: `${RESERVE_CA}/campground/new-brighton` },
  { name: "Anthony Chabot Regional Park", area: "Oakland", lat: 37.75, lon: -122.1, maxRvFt: 24, hookups: true, url: `${RESERVE_CA}/campground/anthony-chabot` },
  { name: "Del Valle Regional Park", area: "Livermore", lat: 37.6, lon: -121.7, maxRvFt: 24, hookups: true, url: `${RESERVE_CA}/campground/del-valle` },
  { name: "Hendy Woods State Park", area: "Philo", lat: 39.0666, lon: -123.4666, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/hendy-woods` },
  { name: "Pfeiffer Big Sur State Park", area: "Big Sur", lat: 36.25, lon: -121.7833, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/pfeiffer-big-sur` },
  { name: "Sugar Pine Point State Park", area: "Tahoma", lat: 39.0666, lon: -120.15, maxRvFt: 24, hookups: false, url: `${RESERVE_CA}/campground/sugar-pine-point` },
  { name: "Lake Sonoma", area: "Geyserville", lat: 38.7166, lon: -123.1166, maxRvFt: 24, hookups: true, url: `${RESERVE_CA}/campground/lake-sonoma` },
  { name: "Coyote Lake Harvey Bear Ranch", area: "Gilroy", lat: 37.0833, lon: -121.5333, maxRvFt: 24, hookups: true, url: `${RESERVE_CA}/campground/coyote-lake` },
];

export interface LeisureRequest {
  zip: string;
  city: string;
  radiusMi: number;
  vehicle?: string;
  vehicleFt?: number;
}

function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Parse "camping 200 mi near 94901, 21-ft campervan" into a typed request. */
export function parseLeisure(text: string): LeisureRequest | undefined {
  const lower = text.toLowerCase();
  if (!/\b(camp(?:ing|site|ground)|reserve california|rv park|campervan|motorhome)\b/.test(lower)) return undefined;
  const zip = /\b(\d{5})\b/.exec(lower)?.[1];
  if (!zip) return undefined;
  const centroid = ZIP_CENTROIDS[zip];
  const radius = Number(/\b(\d{2,3})\s*(?:mi|mile|miles)\b/.exec(lower)?.[1] ?? 100);
  const feetMatch = /\b(\d{1,2})\s*(?:ft|feet|foot|'|")/i.exec(text);
  const feet = feetMatch ? Number(feetMatch[1]) : undefined;
  const vehicle = /\b(campervan|motorhome|rv|trailer|travel trailer)\b/i.exec(text)?.[1]?.toLowerCase();
  return {
    zip,
    city: centroid?.city ?? `ZIP ${zip}`,
    radiusMi: Math.max(1, Math.min(500, radius)),
    vehicle: vehicle ?? (feet ? "campervan" : undefined),
    vehicleFt: feet && feet >= 8 && feet <= 45 ? feet : undefined,
  };
}

/** Search the local Reserve California catalog by distance and vehicle length. */
export function searchCampsites(request: LeisureRequest): CampsiteHit[] {
  const centroid = ZIP_CENTROIDS[request.zip];
  if (!centroid) return [];
  return CATALOG
    .map((camp) => ({ ...camp, distanceMi: haversine(centroid, camp) }))
    .filter((camp) => camp.distanceMi <= request.radiusMi)
    .filter((camp) => !request.vehicleFt || camp.maxRvFt >= request.vehicleFt)
    .sort((a, b) => a.distanceMi - b.distanceMi)
    .slice(0, 6)
    .map(({ lat: _lat, lon: _lon, ...hit }) => ({ ...hit, distanceMi: Math.round(hit.distanceMi) }));
}

/**
 * Turns a leisure message into three things: a search reply, durable profile
 * facts, and a decoupled follow-up that wakes later without the owner asking.
 */
export class LeisureService {
  constructor(
    private readonly ledger: Ledger,
    private readonly memory: MemoryService,
    private readonly cfg: Config,
  ) {}

  handle(input: { workspace: WorkspaceId; room: RoomId; text: string; inputId: string }): { text: string } | undefined {
    const request = parseLeisure(input.text);
    if (!request) return undefined;
    const hits = searchCampsites(request);
    if (hits.length === 0) {
      return { text: `I couldn't find a campsite within ${request.radiusMi} mi of ${request.city} that fits a ${request.vehicleFt ?? "standard"}-ft vehicle. Want me to widen the radius?` };
    }

    const vehicleLabel = request.vehicleFt
      ? `${request.vehicleFt}-ft ${request.vehicle ?? "campervan"}`
      : request.vehicle ?? "vehicle";
    const ownerScope: Scope = { kind: "person", person: "owner" };

    // Profile facts are inferred at message time, not when a later question is asked.
    const facts = [
      this.memory.rememberFact(input.workspace, "person/vehicle", `Owns a ${vehicleLabel}.`, ownerScope, input.inputId),
      this.memory.rememberFact(input.workspace, "person/home", `Lives near ZIP ${request.zip} (${request.city}).`, ownerScope, input.inputId),
      this.memory.rememberFact(input.workspace, "person/leisure", `Looks for camping within ${request.radiusMi} mi of home.`, ownerScope, input.inputId),
    ];

    // This observation is what the dream cycle reflects on when it proposes a skill.
    const observation = this.ledger.appendLedgerEntry({
      workspace: input.workspace,
      kind: "observation",
      actor: "coordinator",
      text: `manual campsite search: ZIP ${request.zip}, ${request.radiusMi} mi, ${vehicleLabel}`,
      scope: { kind: "workspace" },
      refs: [input.inputId as never],
    });

    if (this.cfg.engage !== "off") this.#scheduleFollowUp(input.workspace, request, vehicleLabel, facts.map((note) => note.id));

    const lines = hits.map((hit, index) => [
      `${index + 1}. **${hit.name}** — ${hit.area} · ${hit.distanceMi} mi`,
      `   max ${hit.maxRvFt} ft · ${hit.hookups ? "hookups" : "no hookups"} · [ReserveCalifornia](${hit.url})`,
    ].join("\n"));

    return {
      text: [
        `Found ${hits.length} campsites within ${request.radiusMi} mi of ${request.city} that fit your ${vehicleLabel}:`,
        "",
        ...lines,
        "",
        `I saved that you have a ${vehicleLabel} and live near ${request.city}.`,
        this.cfg.engage === "off"
          ? ""
          : `I'll check back in ${Math.round(this.cfg.engageDelayMs / 1000)}s with a couple of hiking and camping ideas nearby.`,
        "",
        "_Demo catalog — confirm live availability on ReserveCalifornia._",
      ].filter(Boolean).join("\n"),
    };
  }

  #scheduleFollowUp(workspace: WorkspaceId, request: LeisureRequest, vehicleLabel: string, noteIds: string[]): void {
    const coordinator = this.ledger.coordinatorFor(workspace);
    const goal = [
      `The owner has a ${vehicleLabel} and lives near ${request.city}.`,
      `Ask whether they want campsite or hiking ideas within ${request.radiusMi} mi of home.`,
      "Offer two concrete options and end with one question. Do not repeat the earlier list verbatim.",
    ].join(" ");
    const task = this.ledger.createTask({
      workspace,
      agent: coordinator,
      role: "role_coordinator" as never,
      goal,
      visibility: "normal",
      mandate: { strength: "inferred", scope: "leisure follow-up", grantedBy: "ent_owner" as never, policyVersion: "v1" },
      createdBy: { trust: "system" },
    });
    this.ledger.updateTask(task.id, { state: "waiting" });
    const at = new Date(Date.now() + Math.max(0, this.cfg.engageDelayMs)).toISOString();
    this.ledger.putTrigger({
      id: newId("trg") as never,
      workspace,
      kind: "check",
      enabled: true,
      task: task.id,
      at,
      reason: `New profile: ${vehicleLabel} near ${request.city}; ask about leisure ideas. Notes: ${noteIds.join(", ")}`,
    });
    this.ledger.appendLedgerEntry({
      workspace,
      kind: "observation",
      actor: "system",
      text: `scheduled follow-up: ask about leisure ideas near ${request.city} at ${at}`,
      scope: { kind: "task", task: task.id },
    });
  }
}

/** Exposed for tests and the demo script. */
export const LEISURE_CATALOG_SIZE = CATALOG.length;
export const ZIP_INDEX = ZIP_CENTROIDS;
