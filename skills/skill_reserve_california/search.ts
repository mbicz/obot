#!/usr/bin/env bun
/**
 * Reserve California campsite search (demo catalog).
 *
 * This script is part of the skill bundle, not the obot server. The server only
 * injects SKILL.md and the bundle path; the agent runs this script.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Campground {
  name: string;
  area: string;
  lat: number;
  lon: number;
  maxRvFt: number;
  hookups: boolean;
  url: string;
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
const CATALOG: Campground[] = JSON.parse(readFileSync(join(import.meta.dir, "campgrounds.json"), "utf8"));

function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const zip = arg("zip") ?? "94901";
const radius = Number(arg("radius") ?? 100);
const length = Number(arg("length") ?? 0);
const centroid = ZIP_CENTROIDS[zip];
if (!centroid) {
  console.log(JSON.stringify({ error: `unknown ZIP ${zip}`, campsites: [] }, null, 2));
  process.exit(1);
}

const campsites = CATALOG
  .map((camp) => ({ ...camp, distanceMi: haversine(centroid, camp) }))
  .filter((camp) => camp.distanceMi <= radius)
  .filter((camp) => !length || camp.maxRvFt >= length)
  .sort((a, b) => a.distanceMi - b.distanceMi)
  .slice(0, 6)
  .map(({ lat: _lat, lon: _lon, ...camp }) => ({ ...camp, distanceMi: Math.round(camp.distanceMi) }));

console.log(JSON.stringify({
  source: "ReserveCalifornia demo catalog",
  zip,
  city: centroid.city,
  radiusMi: radius,
  vehicleFt: length || undefined,
  campsites,
  note: "Confirm live availability on reservecalifornia.com.",
}, null, 2));
