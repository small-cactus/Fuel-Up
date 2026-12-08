/**
 * Zero-dependency brand-agnostic 5-mile local floor Spike Alert Scorer (HGB-Area-V1).
 * Evaluates local cheapest-3 regular gas floor jumps across 5mi / 10mi / 25mi rings
 * without tying predictions to any single station brand.
 *
 * Works identically in Node.js, Deno (Supabase Edge Functions), and Cloudflare Workers.
 */

const EARTH_RADIUS_MILES = 3958.8;

export function distanceMiles(lat1, lon1, lat2, lon2) {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function percentileSorted(sorted, pct) {
  if (!sorted.length) return NaN;
  if (sorted.length === 1) return sorted[0];
  const pos = (pct / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function computeCheap3Summary(pricesWithIds) {
  const valid = pricesWithIds
    .filter((x) => Number.isFinite(x?.price) && x.price > 0.5 && x.price < 15)
    .sort((a, b) => a.price - b.price);
  if (valid.length === 0) {
    return { count: 0, cheap3: NaN, p20: NaN, med: NaN, p80: NaN, cheapestStationId: null, cheapestPrice: NaN };
  }
  const vals = valid.map((x) => x.price);
  const topK = vals.slice(0, Math.min(3, vals.length));
  const cheap3 = topK.reduce((s, v) => s + v, 0) / topK.length;
  return {
    count: vals.length,
    cheap3,
    p20: percentileSorted(vals, 20),
    med: percentileSorted(vals, 50),
    p80: percentileSorted(vals, 80),
    cheapestStationId: valid[0].stationId ?? null,
    cheapestPrice: valid[0].price,
  };
}

export function scoreHgbTree(tree, row) {
  let node = 0;
  const { f, t, m, l, r, v, leaf } = tree;
  while (leaf[node] === 0) {
    const val = row[f[node]];
    if (val === null || val === undefined || !Number.isFinite(val)) {
      node = m[node] ? l[node] : r[node];
    } else {
      node = val <= t[node] ? l[node] : r[node];
    }
  }
  return v[node];
}

export function predictAreaSpikeProbability(model, featureRowOrMap) {
  let row;
  if (Array.isArray(featureRowOrMap)) {
    row = featureRowOrMap;
  } else {
    const names = model.features;
    row = new Array(names.length);
    for (let i = 0; i < names.length; i++) {
      const val = featureRowOrMap[names[i]];
      row[i] = val === undefined || val === null || !Number.isFinite(val) ? NaN : val;
    }
  }
  let logOdds = model.init_log_odds;
  const trees = model.trees;
  for (let i = 0; i < trees.length; i++) {
    logOdds += scoreHgbTree(trees[i], row);
  }
  return 1 / (1 + Math.exp(-logOdds));
}

function meanOf(arr) {
  let s = 0;
  let c = 0;
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) {
      s += arr[i];
      c += 1;
    }
  }
  return c > 0 ? s / c : NaN;
}

function saneDeltaCents(nowPrice, oldPrice) {
  if (!Number.isFinite(nowPrice) || !Number.isFinite(oldPrice)) return NaN;
  const d = (nowPrice - oldPrice) * 100;
  return Math.abs(d) <= 150 ? d : NaN;
}

/**
 * Compute the exact 38 stationary brand-agnostic area features for one watched user area.
 *
 * Each station in `stations` has:
 *   { stationId, lat, lon, priceNow, ageHours, price2h, price6h, price12h, price24h }
 * `stateStats` has optional { fh12_6h, fh12_12h, dp_6h, dp_12h }.
 */
export function buildAreaSpikeFeatures({
  centerLat,
  centerLon,
  localHour,
  stations,
  stateStats = {},
  maxFreshAgeHours = 12,
}) {
  const ring5 = [];
  const ring10 = [];
  const ring25 = [];

  for (const s of stations) {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
    const dist = distanceMiles(centerLat, centerLon, s.lat, s.lon);
    if (dist <= 25) {
      ring25.push(s);
      if (dist <= 10) {
        ring10.push(s);
        if (dist <= 5) ring5.push(s);
      }
    }
  }

  const fresh5Now = ring5
    .filter((s) => Number.isFinite(s.priceNow) && (!Number.isFinite(s.ageHours) || s.ageHours <= maxFreshAgeHours))
    .map((s) => ({ stationId: s.stationId, price: s.priceNow }));
  const sum5Now = computeCheap3Summary(fresh5Now);

  const sum5_6h = computeCheap3Summary(
    ring5.filter((s) => Number.isFinite(s.price6h)).map((s) => ({ stationId: s.stationId, price: s.price6h }))
  );
  const sum5_12h = computeCheap3Summary(
    ring5.filter((s) => Number.isFinite(s.price12h)).map((s) => ({ stationId: s.stationId, price: s.price12h }))
  );
  const sum5_24h = computeCheap3Summary(
    ring5.filter((s) => Number.isFinite(s.price24h)).map((s) => ({ stationId: s.stationId, price: s.price24h }))
  );

  function ringWave(list) {
    const d2 = [];
    const d6 = [];
    const d12 = [];
    const hk2 = [];
    const hk6 = [];
    const hk12 = [];
    const ct6 = [];
    const pHk12 = [];
    let nHk12 = 0;

    for (const s of list) {
      const v2 = saneDeltaCents(s.priceNow, s.price2h);
      const v6 = saneDeltaCents(s.priceNow, s.price6h);
      const v12 = saneDeltaCents(s.priceNow, s.price12h);
      if (Number.isFinite(v2)) {
        d2.push(v2);
        hk2.push(v2 >= 12 ? 1 : 0);
      }
      if (Number.isFinite(v6)) {
        d6.push(v6);
        hk6.push(v6 >= 12 ? 1 : 0);
        ct6.push(v6 <= -5 ? 1 : 0);
      }
      if (Number.isFinite(v12)) {
        d12.push(v12);
        const isHk = v12 >= 12 ? 1 : 0;
        hk12.push(isHk);
        if (isHk) {
          nHk12 += 1;
          pHk12.push(s.priceNow);
        }
      }
    }
    const ceilingPrice = meanOf(pHk12);
    const gap12 = Number.isFinite(ceilingPrice) && Number.isFinite(sum5Now.cheap3)
      ? (ceilingPrice - sum5Now.cheap3) * 100
      : 0;
    return {
      fh2: meanOf(hk2),
      fh6: meanOf(hk6),
      fh12: meanOf(hk12),
      nHk12,
      gap12,
      ceilingPrice,
      fc6: meanOf(ct6),
      dp6: meanOf(d6),
      dp12: meanOf(d12),
    };
  }

  const w5 = ringWave(ring5);
  const w10 = ringWave(ring10);
  const w25 = ringWave(ring25);

  const p80MinusCheap3 = (sum5Now.p80 - sum5Now.cheap3) * 100;
  const p80MinusP20 = (sum5Now.p80 - sum5Now.p20) * 100;
  const prevP80MinusP20 = (sum5_12h.p80 - sum5_12h.p20) * 100;
  const spreadExpand12 = p80MinusP20 - prevP80MinusP20;
  const medMinusCheap3 = (sum5Now.med - sum5Now.cheap3) * 100;
  const waveAccel = Number.isFinite(w25.fh2) && Number.isFinite(w25.fh12)
    ? w25.fh2 / (w25.fh12 + 0.02)
    : 0;

  const h = Number.isFinite(localHour) ? ((localHour % 24) + 24) % 24 : 12;
  const features = {
    in5_frac_hiked12_6h: w5.fh6,
    in5_frac_hiked12_12h: w5.fh12,
    in5_n_hiked12_12h: w5.nHk12,
    in5_hiked_ceiling_gap_12h: w5.gap12,
    in5_p80_minus_cheap3: p80MinusCheap3,
    in5_p80_minus_p20: p80MinusP20,
    in5_spread_expand_12h: spreadExpand12,
    in5_med_minus_cheap3: medMinusCheap3,
    in5_frac_cut5_6h: w5.fc6,
    in5_dp_6h: w5.dp6,
    in5_dp_12h: w5.dp12,
    in10_frac_hiked12_6h: w10.fh6,
    in10_frac_hiked12_12h: w10.fh12,
    in10_n_hiked12_12h: w10.nHk12,
    in10_hiked_ceiling_gap_12h: w10.gap12,
    in10_dp_6h: w10.dp6,
    in10_dp_12h: w10.dp12,
    in10_frac_cut5_6h: w10.fc6,
    in25_frac_hiked12_2h: w25.fh2,
    in25_frac_hiked12_6h: w25.fh6,
    in25_frac_hiked12_12h: w25.fh12,
    in25_hiked_ceiling_gap_12h: w25.gap12,
    in25_dp_6h: w25.dp6,
    in25_dp_12h: w25.dp12,
    in25_wave_accel: waveAccel,
    state_fh12_6h: Number.isFinite(stateStats.fh12_6h) ? stateStats.fh12_6h : NaN,
    state_fh12_12h: Number.isFinite(stateStats.fh12_12h) ? stateStats.fh12_12h : NaN,
    state_dp_6h: Number.isFinite(stateStats.dp_6h) ? stateStats.dp_6h : NaN,
    state_dp_12h: Number.isFinite(stateStats.dp_12h) ? stateStats.dp_12h : NaN,
    cheap3_dp_6h: saneDeltaCents(sum5Now.cheap3, sum5_6h.cheap3),
    cheap3_dp_12h: saneDeltaCents(sum5Now.cheap3, sum5_12h.cheap3),
    cheap3_dp_24h: saneDeltaCents(sum5Now.cheap3, sum5_24h.cheap3),
    med_dp_6h: saneDeltaCents(sum5Now.med, sum5_6h.med),
    med_dp_12h: saneDeltaCents(sum5Now.med, sum5_12h.med),
    med_dp_24h: saneDeltaCents(sum5Now.med, sum5_24h.med),
    n_fresh_5mi: sum5Now.count,
    local_hour_sin: Math.sin((2 * Math.PI * h) / 24),
    local_hour_cos: Math.cos((2 * Math.PI * h) / 24),
  };

  return {
    features,
    summary5mi: sum5Now,
    ceilingPrice10mi: w10.ceilingPrice,
    ceilingPrice25mi: w25.ceilingPrice,
    localHour: h,
  };
}

/**
 * Round expected price cleanly to nearest $0.05 (matches "near $3.50" natural copy).
 */
export function roundExpectedPrice(price) {
  if (!Number.isFinite(price) || price <= 0) return NaN;
  return Math.round(price * 20) / 20;
}

export function evaluateAreaSpikeAlert(model, builtArea, options = {}) {
  const {
    probThreshold = model.meta?.recommended_threshold ?? 0.65,
    minFresh5mi = 5,
    minExpectedJumpCents = 15,
    minLocalHour = 8,
    maxLocalHour = 18,
  } = options;

  const f = builtArea.features;
  const s5 = builtArea.summary5mi;

  // Estimate expected post-wave floor from observed hiked ceiling (conservative: blend 80% of hiked gap, capped at +65c)
  const rawGap = Number.isFinite(f.in10_hiked_ceiling_gap_12h) && f.in10_n_hiked12_12h >= 3
    ? f.in10_hiked_ceiling_gap_12h
    : f.in25_hiked_ceiling_gap_12h;
  const conservativeJumpCents = Number.isFinite(rawGap) ? Math.min(65, Math.max(0, rawGap * 0.85)) : 0;
  const lowPrice = Number.isFinite(s5.cheap3) ? Math.round(s5.cheap3 * 100) / 100 : NaN;
  const expectedPrice = Number.isFinite(lowPrice)
    ? roundExpectedPrice(lowPrice + conservativeJumpCents / 100)
    : NaN;
  const displayedJumpCents = Number.isFinite(lowPrice) && Number.isFinite(expectedPrice)
    ? Math.round((expectedPrice - lowPrice) * 100)
    : 0;

  const guards = {
    enoughFreshStations: s5.count >= minFresh5mi && Number.isFinite(lowPrice),
    floorNotAlreadySpiked:
      (!Number.isFinite(f.cheap3_dp_6h) || f.cheap3_dp_6h < 5) &&
      (!Number.isFinite(f.cheap3_dp_12h) || f.cheap3_dp_12h < 6),
    notCuttingMarket: !Number.isFinite(f.in10_frac_cut5_6h) || f.in10_frac_cut5_6h < 0.15,
    verifiableLocalWave:
      (f.in10_n_hiked12_12h >= 3 && f.in10_hiked_ceiling_gap_12h >= 12) ||
      (f.in25_frac_hiked12_12h >= 0.12 && f.in25_hiked_ceiling_gap_12h >= 15),
    meaningfulJump: displayedJumpCents >= minExpectedJumpCents,
    daytimeWindow:
      builtArea.localHour === undefined ||
      (builtArea.localHour >= minLocalHour && builtArea.localHour <= maxLocalHour),
  };

  const probability = predictAreaSpikeProbability(model, f);
  const allGuardsPass = Object.values(guards).every(Boolean);

  return {
    shouldAlert: allGuardsPass && probability >= probThreshold,
    probability,
    lowPrice,
    expectedPrice,
    expectedJumpCents: displayedJumpCents,
    anchorStationId: s5.cheapestStationId,
    guards,
  };
}

/**
 * Decide whether a previously accepted spike alert qualifies for the
 * McDonald's-style "We were right!" / "Prices went up X¢ today." follow-up.
 *
 * Strictly enforces:
 *   1. User MUST have clicked the original alert (`openedAt` present)
 *   2. Original alert was sent 18 to 54 hours ago
 *   3. Brand-agnostic local floor (`cheap3` across their watched stations) ACTUALLY rose >= +12c
 *   4. Local daytime hour (9 AM to 7 PM)
 */
export function evaluateSpikeFollowup({
  alertLowPrice,
  watchedCurrentPrices,
  openedAt,
  attemptedAtMs,
  nowMs = Date.now(),
  localHour = 12,
  minVerifiedJumpCents = 12,
  minElapsedHours = 18,
  maxElapsedHours = 54,
}) {
  const elapsedHours = (nowMs - attemptedAtMs) / 3600_000;
  const currentSummary = computeCheap3Summary(
    (watchedCurrentPrices || []).map((p, i) =>
      typeof p === 'number' ? { stationId: String(i), price: p } : p
    )
  );
  const verifiedLowPrice = Number.isFinite(currentSummary.cheap3)
    ? Math.round(currentSummary.cheap3 * 100) / 100
    : NaN;
  const verifiedJumpCents =
    Number.isFinite(verifiedLowPrice) && Number.isFinite(alertLowPrice)
      ? Math.round((verifiedLowPrice - alertLowPrice) * 100)
      : 0;

  const userClickedFirstAlert = Boolean(openedAt);
  const inTimeWindow = elapsedHours >= minElapsedHours && elapsedHours <= maxElapsedHours;
  const expired = elapsedHours > maxElapsedHours;
  const daytime = localHour >= 9 && localHour <= 19;
  const enoughCurrentPrices = currentSummary.count >= 3 && Number.isFinite(verifiedLowPrice);
  const verifiedJump = enoughCurrentPrices && verifiedJumpCents >= minVerifiedJumpCents;

  if (!userClickedFirstAlert) {
    return {
      shouldSend: false,
      action: expired ? 'skip_not_opened' : 'wait',
      verifiedLowPrice,
      verifiedJumpCents,
      reason: 'first_alert_not_opened',
    };
  }
  if (elapsedHours < minElapsedHours) {
    return { shouldSend: false, action: 'wait', verifiedLowPrice, verifiedJumpCents, reason: 'too_early' };
  }
  if (verifiedJump && inTimeWindow && daytime) {
    return {
      shouldSend: true,
      action: 'send_followup',
      verifiedLowPrice,
      verifiedJumpCents,
      reason: 'verified_and_opened',
    };
  }
  if (expired) {
    return {
      shouldSend: false,
      action: 'skip_no_jump',
      verifiedLowPrice,
      verifiedJumpCents,
      reason: 'window_expired_without_jump',
    };
  }
  return {
    shouldSend: false,
    action: 'wait',
    verifiedLowPrice,
    verifiedJumpCents,
    reason: verifiedJump ? 'outside_daytime' : 'jump_not_yet_verified',
  };
}
