// 서울 자치구·행정동 경계로 좌표가 신고된 지역 안에 있는지 확인하는 공용 도구.
// report-coordinate-quality.mjs와 geocode-apartments.mjs가 함께 씁니다.
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as turf from "@turf/turf";

export function normalize(value) {
  return String(value ?? "").replace(/\s+/g, "");
}

// 법정동과 행정동 이름 차이(개포동 ↔ 개포4동)는 같은 동으로 봅니다.
export function dongFamilyName(value) {
  return normalize(value).replace(/\d+동$/, "동");
}

function entry(feature) {
  const [minLng, minLat, maxLng, maxLat] = turf.bbox(feature);
  return {
    id: String(feature.properties.id),
    name: feature.properties.name,
    feature,
    bbox: { minLng, minLat, maxLng, maxLat },
  };
}

export async function loadSeoulRegions(dir = path.resolve("public/boundaries")) {
  const [sigg, dong] = await Promise.all([
    readFile(path.join(dir, "seoul-sigg.geojson"), "utf8").then(JSON.parse),
    readFile(path.join(dir, "seoul-dong.geojson"), "utf8").then(JSON.parse),
  ]);
  return { districts: sigg.features.map(entry), dongs: dong.features.map(entry) };
}

export function findRegionAt(lat, lng, entries) {
  const pt = turf.point([lng, lat]);
  for (const e of entries) {
    const b = e.bbox;
    if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
    if (turf.booleanPointInPolygon(pt, e.feature)) return e;
  }
  return null;
}

/** 문제가 없으면 null, 있으면 outside-seoul / district-mismatch / dong-missing / dong-mismatch */
export function coordinateIssue(regions, { lat, lng, district, neighborhood }) {
  const districtAt = findRegionAt(lat, lng, regions.districts);
  const dongAt = findRegionAt(lat, lng, regions.dongs);
  const sameDistrict = !!districtAt && normalize(district) === normalize(districtAt.name);
  let issue = null;
  if (!sameDistrict) {
    // 경계 바로 옆이면 문제로 보지 않습니다(경계선 단순화 오차).
    if (!insideDeclaredDistrict(regions, lat, lng, district)) issue = districtAt ? "district-mismatch" : "outside-seoul";
  } else if (neighborhood != null && !dongAt) issue = "dong-missing";
  else if (neighborhood != null && dongFamilyName(neighborhood) !== dongFamilyName(dongAt.name)) issue = "dong-mismatch";
  return { issue, districtAt, dongAt };
}

// 경계선 자료가 단순화돼 있어 경계 바로 옆 단지는 이웃 구로 잡힐 수 있습니다.
// 이 거리 안이면 같은 구로 봅니다.
export const BORDER_TOLERANCE_M = 150;

export function distanceToRegion(entry, lat, lng) {
  const pt = turf.point([lng, lat]);
  if (turf.booleanPointInPolygon(pt, entry.feature)) return 0;
  const geometry = entry.feature.geometry;
  const rings = geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
  return Math.min(...rings.map((ring) => turf.pointToLineDistance(pt, turf.lineString(ring), { units: "meters" })));
}

/** 좌표가 신고된 자치구 안(또는 경계에서 150m 안)에 있는지. 구가 다르면 다른 단지를 잘못 찾은 것으로 봅니다. */
export function insideDeclaredDistrict(regions, lat, lng, district) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  const declared = regions.districts.find((d) => normalize(d.name) === normalize(district));
  if (!declared) return false;
  return distanceToRegion(declared, lat, lng) <= BORDER_TOLERANCE_M;
}
