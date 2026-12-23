import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { db, migrate } from "../server/db.mjs";
import { insideDeclaredDistrict, loadSeoulRegions } from "./lib/seoul-regions.mjs";

migrate();

const key = process.env.VITE_VWORLD_API_KEY;
if (!key) {
  console.error("VITE_VWORLD_API_KEY is missing.");
  process.exit(1);
}

for (const statement of [
  "ALTER TABLE apartment_complexes ADD COLUMN geocode_source TEXT",
  "ALTER TABLE apartment_complexes ADD COLUMN geocode_score REAL",
]) {
  try {
    db.exec(statement);
  } catch (error) {
    if (!String(error.message).includes("duplicate column name")) throw error;
  }
}

// --recheck: 이미 좌표가 있어도 신고된 자치구 밖에 찍힌 단지만 다시 찾습니다.
const recheck = process.argv.includes("--recheck");
const regions = await loadSeoulRegions();
const inDistrict = (complex, lat, lng) => insideDeclaredDistrict(regions, lat, lng, complex.district);

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : 0;
const cachePath = path.resolve("data/geocode-cache.json");
const cache = existsSync(cachePath)
  ? JSON.parse(await readFile(cachePath, "utf8"))
  : {};

function scoreItem(item, complex) {
  const title = item.title ?? "";
  const category = item.category ?? "";
  const address = [item.address?.road, item.address?.parcel].filter(Boolean).join(" ");
  let score = 0;
  if (title.includes(complex.name) || complex.name.includes(title)) score += 50;
  if (address.includes(complex.district)) score += 15;
  if (address.includes(complex.neighborhood)) score += 20;
  if (category.includes("아파트")) score += 20;
  if (category.includes("공동주택")) score += 12;
  if (category.includes("시설구역경계")) score += 8;
  return score;
}

async function searchComplex(complex) {
  const query = `${complex.address} ${complex.name}`;
  const encoded = encodeURIComponent(query);
  const url =
    `https://api.vworld.kr/req/search?service=search&request=search&version=2.0` +
    `&crs=EPSG:4326&size=5&page=1&type=place&format=json&query=${encoded}&key=${encodeURIComponent(key)}`;
  const response = await fetch(url);
  const json = await response.json();
  const items = json?.response?.result?.items ?? [];
  if (items.length === 0) return null;
  // 이름이 같아도 다른 구의 단지를 고르면 안 되므로(래미안삼성1차가 성수동에 찍히던 문제),
  // 좌표가 신고된 자치구 안에 있는 후보만 씁니다.
  return (
    items
      .filter((item) => inDistrict(complex, Number(item.point?.y), Number(item.point?.x)))
      .map((item) => ({ item, score: scoreItem(item, complex) }))
      .sort((a, b) => b.score - a.score)[0] ?? null
  );
}

const rows = recheck
  ? db
      .prepare(
        `SELECT id, name, district, neighborhood, address, lat, lng, geocode_source
         FROM apartment_complexes ORDER BY district, neighborhood, name`,
      )
      .all()
      .filter((row) => !(row.lat > 0 && row.lng > 0 && inDistrict(row, row.lat, row.lng)))
      .slice(0, limit > 0 ? limit : undefined)
  : db
      .prepare(
        `
    SELECT id, name, district, neighborhood, address, lat, lng, geocode_source
    FROM apartment_complexes
    WHERE geocode_source IS NULL OR geocode_source != 'vworld-place'
    ORDER BY district, neighborhood, name
    ${limit > 0 ? "LIMIT @limit" : ""}
  `,
      )
      .all(limit > 0 ? { limit } : {});
if (recheck) console.log(`자치구 밖에 찍힌 단지 ${rows.length}곳을 다시 찾습니다.`);

const update = db.prepare(`
  UPDATE apartment_complexes
  SET lat = @lat,
      lng = @lng,
      address = COALESCE(@address, address),
      geocode_source = 'vworld-place',
      geocode_score = @score
  WHERE id = @id
`);

let updated = 0;
let missed = 0;

for (const [index, complex] of rows.entries()) {
  // 예전 캐시에 다른 구 좌표가 남아 있으면 버리고 다시 찾습니다.
  const stale = cache[complex.id]?.ok && !inDistrict(complex, cache[complex.id].lat, cache[complex.id].lng);
  if (stale || (recheck && cache[complex.id] && !cache[complex.id].ok)) delete cache[complex.id];
  if (cache[complex.id]) {
    const cached = cache[complex.id];
    if (cached.ok) {
      update.run({ ...cached, id: complex.id });
      updated += 1;
    } else {
      missed += 1;
    }
    continue;
  }

  try {
    const result = await searchComplex(complex);
    if (!result || result.score < 20) {
      cache[complex.id] = { ok: false };
      missed += 1;
    } else {
      const item = result.item;
      const payload = {
        ok: true,
        lat: Number(item.point.y),
        lng: Number(item.point.x),
        address: item.address?.parcel || item.address?.road || null,
        score: result.score,
      };
      cache[complex.id] = payload;
      update.run({ ...payload, id: complex.id });
      updated += 1;
    }
  } catch {
    cache[complex.id] = { ok: false };
    missed += 1;
  }

  if ((index + 1) % 50 === 0) {
    await writeFile(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.log(`Processed ${index + 1}/${rows.length}; updated=${updated}; missed=${missed}`);
  }
}

await writeFile(cachePath, JSON.stringify(cache, null, 2), "utf8");
console.log(`Geocoding complete. updated=${updated}; missed=${missed}; remaining=${Math.max(rows.length - updated - missed, 0)}`);
