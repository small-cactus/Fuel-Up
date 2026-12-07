// Geographic tile indexing (1.0° × 1.0° grid) and compact tuple encoding for R2 tiles.

export const TILE_DEGREES = 1.0;
export const EARTH_RADIUS_MILES = 3958.7613;

export const PRODUCTS = ['regular_gas', 'midgrade_gas', 'premium_gas', 'diesel', 'e85'];
export const PRODUCT_INDEX = Object.fromEntries(PRODUCTS.map((p, i) => [p, i]));

export const FUEL_PRODUCT_BY_TYPE = {
  regular: 'regular_gas',
  midgrade: 'midgrade_gas',
  premium: 'premium_gas',
  diesel: 'diesel',
  e85: 'e85',
};

// Normalize Postgres timestamptz strings ("2026-11-30 00:13:13.787+00") into strict
// ES/Hermes ISO-8601 ("2026-11-30T00:13:13.787Z"). Hermes returns NaN for space/+00.
export function normalizeIsoTimestamp(value) {
  if (!value || typeof value !== 'string') return value || null;
  const c10 = value.charCodeAt(10);
  if (c10 === 84 && value.endsWith('Z')) return value;
  let s = c10 === 32 ? `${value.slice(0, 10)}T${value.slice(11)}` : value;
  if (s.endsWith('+00')) {
    s = `${s.slice(0, -3)}Z`;
  } else if (s.endsWith('+00:00')) {
    s = `${s.slice(0, -6)}Z`;
  } else if (/[+-]\d{2}$/.test(s)) {
    s = `${s}:00`;
  }
  return s;
}

export function tileCoordsForPoint(latitude, longitude) {
  const latIdx = Math.floor(latitude / TILE_DEGREES);
  const lonIdx = Math.floor(longitude / TILE_DEGREES);
  return { latIdx, lonIdx };
}

export function tileKey(latIdx, lonIdx) {
  return `tiles/v2/${latIdx}/${lonIdx}.json.gz`;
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

// Compact tuple layout (v2):
// [0:id, 1:lat, 2:lon, 3:name, 4:line1, 5:city, 6:state, 7:zip,
//  8:rating, 9:ratingsCount, 10:offersE85(0|1), 11:availSrc, 12:observedAt,
//  13:prices([[prodIdx, creditPrice, creditPosted, cashPrice, cashPosted], ...]),
//  14:daily({ [prodIdx]: [null | [price, observedAt, postedTime], ...] })]
export function packStationEntry(entry) {
  const s = entry.station || {};
  const addr = s.address || {};
  const prices = [];
  if (Array.isArray(s.prices)) {
    for (const p of s.prices) {
      const pi = PRODUCT_INDEX[p?.fuelProduct];
      if (pi === undefined) continue;
      const cp = p?.credit?.price ?? null;
      const ct = normalizeIsoTimestamp(p?.credit?.postedTime ?? null);
      const kp = p?.cash?.price ?? null;
      const kt = normalizeIsoTimestamp(p?.cash?.postedTime ?? null);
      if (cp == null && kp == null) continue;
      prices.push([pi, cp, ct, kp, kt]);
    }
  }
  const daily = {};
  if (entry.daily && typeof entry.daily === 'object') {
    for (const [k, series] of Object.entries(entry.daily)) {
      const pi = PRODUCT_INDEX[k] !== undefined ? String(PRODUCT_INDEX[k]) : k;
      if (Array.isArray(series) && series.some((x) => x != null)) {
        daily[pi] = series.map((pt) =>
          Array.isArray(pt) && pt.length >= 3
            ? [pt[0], normalizeIsoTimestamp(pt[1]), normalizeIsoTimestamp(pt[2])]
            : pt
        );
      }
    }
  }
  return [
    String(s.id || ''),
    Number(s.latitude),
    Number(s.longitude),
    s.name || '',
    addr.line1 || '',
    addr.locality || '',
    addr.region || '',
    addr.postalCode || '',
    s.starRating ?? null,
    s.ratingsCount ?? null,
    s.offersE85 ? 1 : 0,
    s.availabilitySource || null,
    normalizeIsoTimestamp(entry.observedAt || null),
    prices,
    Object.keys(daily).length ? daily : null,
  ];
}

export function unpackStationRow(row) {
  if (!Array.isArray(row)) return row;
  const prices = (row[13] || []).map(([pi, cp, ct, kp, kt]) => ({
    fuelProduct: PRODUCTS[pi] || String(pi),
    credit: cp != null ? { price: cp, postedTime: normalizeIsoTimestamp(ct) } : null,
    cash: kp != null ? { price: kp, postedTime: normalizeIsoTimestamp(kt) } : null,
  }));
  const daily = {};
  if (row[14] && typeof row[14] === 'object') {
    for (const [k, series] of Object.entries(row[14])) {
      const prodName = PRODUCTS[Number(k)] || k;
      daily[prodName] = Array.isArray(series)
        ? series.map((pt) =>
            Array.isArray(pt) && pt.length >= 3
              ? [pt[0], normalizeIsoTimestamp(pt[1]), normalizeIsoTimestamp(pt[2])]
              : pt
          )
        : series;
    }
  }
  const station = {
    id: row[0],
    latitude: row[1],
    longitude: row[2],
    name: row[3],
    address: {
      line1: row[4],
      locality: row[5],
      region: row[6],
      postalCode: row[7],
    },
    ...(row[8] != null ? { starRating: row[8] } : {}),
    ...(row[9] != null ? { ratingsCount: row[9] } : {}),
    offersE85: row[10] === 1,
    ...(row[11] ? { availabilitySource: row[11] } : {}),
    prices,
  };
  return {
    station,
    observedAt: normalizeIsoTimestamp(row[12]),
    daily,
  };
}

export async function gzipJson(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipText(arrayBuffer) {
  const stream = new Blob([arrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

export async function gunzipJson(arrayBuffer) {
  return JSON.parse(await gunzipText(arrayBuffer));
}
