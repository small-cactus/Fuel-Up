// Geographic tile indexing (0.5° × 0.5° grid) and compact R2 tile helpers.

export const TILE_DEGREES = 0.5;
export const EARTH_RADIUS_MILES = 3958.7613;

export const FUEL_PRODUCT_BY_TYPE = {
  regular: 'regular_gas',
  midgrade: 'midgrade_gas',
  premium: 'premium_gas',
  diesel: 'diesel',
  e85: 'e85',
};

export function tileCoordsForPoint(latitude, longitude) {
  const latIdx = Math.floor(latitude / TILE_DEGREES);
  const lonIdx = Math.floor(longitude / TILE_DEGREES);
  return { latIdx, lonIdx };
}

export function tileKey(latIdx, lonIdx) {
  return `tiles/v1/${latIdx}/${lonIdx}.json.gz`;
}

export function tileId(latIdx, lonIdx) {
  return `${latIdx}/${lonIdx}`;
}

export function nationalKey(fuelType, requiresE85) {
  return `national/v1/${fuelType}-${requiresE85 ? 'e85' : 'all'}.json`;
}

export function tilesForCircle(latitude, longitude, radiusMiles) {
  const latDeltaDeg = (radiusMiles / EARTH_RADIUS_MILES) * (180 / Math.PI);
  const minLat = Math.max(-90, latitude - latDeltaDeg);
  const maxLat = Math.min(90, latitude + latDeltaDeg);

  let lonDeltaDeg;
  if (Math.abs(latitude) + latDeltaDeg >= 90) {
    lonDeltaDeg = 180;
  } else {
    const ratio = Math.min(1, Math.sin(radiusMiles / EARTH_RADIUS_MILES) / Math.cos((latitude * Math.PI) / 180));
    lonDeltaDeg = Math.asin(ratio) * (180 / Math.PI) + 1e-6;
  }

  const minLatIdx = Math.floor(minLat / TILE_DEGREES);
  const maxLatIdx = Math.floor(maxLat / TILE_DEGREES);

  // Handle antimeridian wrap cleanly (e.g., Alaska / Aleutians).
  const rawMinLon = longitude - lonDeltaDeg;
  const rawMaxLon = longitude + lonDeltaDeg;
  const lonRanges = [];
  if (lonDeltaDeg >= 180) {
    lonRanges.push([-180, 179.999999]);
  } else if (rawMinLon < -180) {
    lonRanges.push([rawMinLon + 360, 179.999999], [-180, rawMaxLon]);
  } else if (rawMaxLon > 180) {
    lonRanges.push([rawMinLon, 179.999999], [-180, rawMaxLon - 360]);
  } else {
    lonRanges.push([rawMinLon, rawMaxLon]);
  }

  const keys = [];
  const seen = new Set();
  for (let latIdx = minLatIdx; latIdx <= maxLatIdx; latIdx++) {
    for (const [lo, hi] of lonRanges) {
      const minLonIdx = Math.floor(lo / TILE_DEGREES);
      const maxLonIdx = Math.floor(hi / TILE_DEGREES);
      for (let lonIdx = minLonIdx; lonIdx <= maxLonIdx; lonIdx++) {
        const key = tileKey(latIdx, lonIdx);
        if (!seen.has(key)) {
          seen.add(key);
          keys.push({ latIdx, lonIdx, id: tileId(latIdx, lonIdx), key });
        }
      }
    }
  }
  return keys;
}

export async function gzipJson(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipJson(arrayBuffer) {
  const stream = new Blob([arrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(stream).text();
  return JSON.parse(text);
}
