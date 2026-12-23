import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { coordinateIssue, loadSeoulRegions } from "./lib/seoul-regions.mjs";

// 기본은 데이터베이스를 검사합니다. DB가 없을 때는 빌드된 지도 파일을 검사할 수 있습니다:
//   node scripts/report-coordinate-quality.mjs --geojson=public/boundaries/seoul-complexes.geojson
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const geojsonPath = arg("geojson");
const reportPath = path.resolve(arg("out") ?? "docs/data-quality-report.md");
const maxRows = Number(arg("limit") ?? 200);
const regions = await loadSeoulRegions();

async function loadRows() {
  if (geojsonPath) {
    const data = JSON.parse(await readFile(path.resolve(geojsonPath), "utf8"));
    return data.features
      .filter((f) => f.geometry?.type === "Point")
      .map((f) => ({
        id: f.properties.id,
        name: f.properties.name,
        district: f.properties.district,
        neighborhood: f.properties.neighborhood,
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
        geocodeSource: f.properties.locationSource ?? null,
      }))
      .sort((a, b) => `${a.district}${a.neighborhood}${a.name}`.localeCompare(`${b.district}${b.neighborhood}${b.name}`, "ko"));
  }
  const { db, migrate } = await import("../server/db.mjs");
  migrate();
  return db

  .prepare(
    `
      SELECT id, name, district, neighborhood, address, lat, lng, geocode_source AS geocodeSource
      FROM apartment_complexes
      WHERE lat > 0 AND lng > 0
      ORDER BY district, neighborhood, name
    `,
  )
  .all();
}

const rows = await loadRows();

const issues = [];
const counts = new Map();

for (const row of rows) {
  const { issue: type, districtAt, dongAt } = coordinateIssue(regions, row);
  if (!type) continue;
  counts.set(type, (counts.get(type) ?? 0) + 1);
  issues.push({
    ...row,
    issue: type,
    coordinateDistrict: districtAt?.name ?? "-",
    coordinateDong: dongAt?.name ?? "-",
  });
}

// 구가 다르거나 서울 밖인 심각한 문제를 먼저 보여 줍니다.
const severity = { "outside-seoul": 0, "district-mismatch": 1, "dong-missing": 2, "dong-mismatch": 3 };
issues.sort((a, b) => severity[a.issue] - severity[b.issue]);

const issueLines = issues.slice(0, maxRows).map((row) =>
  [
    row.issue,
    row.id,
    row.name,
    `${row.district} ${row.neighborhood}`,
    `${row.coordinateDistrict} ${row.coordinateDong}`,
    `${Number(row.lat).toFixed(6)}, ${Number(row.lng).toFixed(6)}`,
    row.geocodeSource ?? "-",
  ].join(" | "),
);

const markdown = `# Apartment Coordinate Data Quality Report

Generated: ${new Date().toISOString()}
Source: ${geojsonPath ? path.relative(process.cwd(), path.resolve(geojsonPath)) : "SQLite database (apartment_complexes)"}

This report compares each apartment complex's declared database region against the administrative district/dong that contains its stored latitude/longitude. Legal-dong to administrative-dong family differences, such as 개포동 to 개포4동, are treated as compatible.

## Summary

- Total complexes checked: ${rows.length.toLocaleString()}
- Complexes with coordinate/region issues: ${issues.length.toLocaleString()}
- Outside Seoul boundary: ${(counts.get("outside-seoul") ?? 0).toLocaleString()}
- District mismatch: ${(counts.get("district-mismatch") ?? 0).toLocaleString()}
- Dong boundary missing: ${(counts.get("dong-missing") ?? 0).toLocaleString()}
- Dong mismatch: ${(counts.get("dong-mismatch") ?? 0).toLocaleString()}

## Issue Sample

Showing up to ${maxRows.toLocaleString()} rows.

issue | id | name | declared region | coordinate region | lat/lng | geocode source
--- | --- | --- | --- | --- | --- | ---
${issueLines.length ? issueLines.join("\n") : "No issues found. | - | - | - | - | - | -"}

## Recommended Handling

- Keep the apartments API filtering strict so mismatched complexes do not leak into selected dong views.
- Re-geocode rows in this report before using them for apartment-level marker placement.
- When a coordinate is intentionally approximate, mark it in the geocode source field and avoid showing it as exact.
`;

await mkdir(path.dirname(reportPath), { recursive: true });
await writeFile(reportPath, markdown);

console.log(`checked=${rows.length} issues=${issues.length} report=${reportPath}`);
