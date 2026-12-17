import { buildUpstreamStationGraphQLRequest as buildGasBuddyGraphQLRequest } from './upstreamRequest.mjs';
import { providerResponseEvidence } from './providerResponseEvidence.mjs';
import { executionRegionForState } from './nationalRegions.mjs';
import { NationalPriceError, readNationalResponse } from './nationalPriceTransport.mjs';

export const STATE_NAMES = Object.fromEntries([
  ['AL', 'Alabama'],
  ['AK', 'Alaska'],
  ['AZ', 'Arizona'],
  ['AR', 'Arkansas'],
  ['CA', 'California'],
  ['CO', 'Colorado'],
  ['CT', 'Connecticut'],
  ['DE', 'Delaware'],
  ['DC', 'District of Columbia'],
  ['FL', 'Florida'],
  ['GA', 'Georgia'],
  ['HI', 'Hawaii'],
  ['ID', 'Idaho'],
  ['IL', 'Illinois'],
  ['IN', 'Indiana'],
  ['IA', 'Iowa'],
  ['KS', 'Kansas'],
  ['KY', 'Kentucky'],
  ['LA', 'Louisiana'],
  ['ME', 'Maine'],
  ['MD', 'Maryland'],
  ['MA', 'Massachusetts'],
  ['MI', 'Michigan'],
  ['MN', 'Minnesota'],
  ['MS', 'Mississippi'],
  ['MO', 'Missouri'],
  ['MT', 'Montana'],
  ['NE', 'Nebraska'],
  ['NV', 'Nevada'],
  ['NH', 'New Hampshire'],
  ['NJ', 'New Jersey'],
  ['NM', 'New Mexico'],
  ['NY', 'New York State'],
  ['NC', 'North Carolina'],
  ['ND', 'North Dakota'],
  ['OH', 'Ohio'],
  ['OK', 'Oklahoma'],
  ['OR', 'Oregon'],
  ['PA', 'Pennsylvania'],
  ['RI', 'Rhode Island'],
  ['SC', 'South Carolina'],
  ['SD', 'South Dakota'],
  ['TN', 'Tennessee'],
  ['TX', 'Texas'],
  ['UT', 'Utah'],
  ['VT', 'Vermont'],
  ['VA', 'Virginia'],
  ['WA', 'Washington'],
  ['WV', 'West Virginia'],
  ['WI', 'Wisconsin'],
  ['WY', 'Wyoming'],
]);
const selection = 'count results{id latitude longitude address{region country}}';
const locationFields = 'displayName regionCode countryCode latitude longitude';

function stationSelection(filter = '') {
  const args = filter ? filter + ',' : '';
  return `stations(${args}limit:10000,maxAge:0,priority:"locality"){${selection}}`;
}

function locationSelection(alias, lookup, stations) {
  return `${alias}:locationBySearchTerm(${lookup},priority:"locality"){${locationFields} ${stations}}`;
}

function scopedPartitionQuery(name, state, filter, ids) {
  const stations = ids.map((id, index) => `s${index}:${stationSelection(`${filter}:${id}`)}`).join(' ');
  const scope = locationSelection('scope', `search:${JSON.stringify(STATE_NAMES[state])}`, stations);
  return `query ${name}{${scope}}`;
}


export function discoveryQuery(task, region) {
  const stateAllowed = (state) => {
    if (!STATE_NAMES[state] || executionRegionForState(state) !== region)
      throw new NationalPriceError('DISCOVERY_REGION_MISMATCH');
  };
  if (task.kind === 'states') {
    if (
      !Array.isArray(task.states) ||
      !task.states.length ||
      task.states.length > 4 ||
      new Set(task.states).size !== task.states.length
    )
      throw new NationalPriceError('INVALID_DISCOVERY_STATES');
    task.states.forEach(stateAllowed);
    if (task.searchStyle && !['name', 'code', 'qualified'].includes(task.searchStyle))
      throw new NationalPriceError('INVALID_SEARCH_STYLE');
    const locations = task.states.map((state, index) => {
      let search = STATE_NAMES[state] + ', United States';
      if (task.searchStyle === 'name') search = STATE_NAMES[state];
      if (task.searchStyle === 'code') search = state;
      return locationSelection(`s${index}`, `search:${JSON.stringify(search)}`, stationSelection());
    });
    return `query NationalInventory{${locations.join(' ')}}`;
  }
  stateAllowed(task.state);
  if (task.kind === 'brands') {
    if (
      !Array.isArray(task.brandIds) ||
      !task.brandIds.length ||
      task.brandIds.length > 8 ||
      task.brandIds.some((id) => !Number.isInteger(id) || id < 0 || id > 100000)
    )
      throw new NationalPriceError('INVALID_DISCOVERY_BRANDS');
    return scopedPartitionQuery('BrandInventory', task.state, 'brandId', task.brandIds);
  }
  if (task.kind === 'fuels') {
    if (
      !Array.isArray(task.fuelIds) ||
      !task.fuelIds.length ||
      task.fuelIds.length > 2 ||
      task.fuelIds.some((id) => ![1, 2, 3, 4, 5].includes(id))
    )
      throw new NationalPriceError('INVALID_DISCOVERY_FUELS');
    return scopedPartitionQuery('FuelInventory', task.state, 'fuel', task.fuelIds);
  }
  if (task.kind === 'nearby') {
    // Targeted reconciliation only. Bounds prevent a task assigned to East from
    // querying western states; Texas points are generated inside its polygon.
    const bounds =
      task.state === 'TX'
        ? [25.8, 36.6, -106.7, -93.4]
        : task.state === 'DC'
          ? [38.8, 39, -77.12, -76.9]
          : null;
    const points = task.points || [{ latitude: task.latitude, longitude: task.longitude }];
    if (
      !bounds ||
      !Array.isArray(points) ||
      !points.length ||
      points.length > 32 ||
      points.some(
        (p) =>
          !Number.isFinite(p.latitude) ||
          !Number.isFinite(p.longitude) ||
          p.latitude < bounds[0] ||
          p.latitude > bounds[1] ||
          p.longitude < bounds[2] ||
          p.longitude > bounds[3]
      )
    )
      throw new NationalPriceError('INVALID_DISCOVERY_COORDINATE');
    const locations = points.map(({ latitude, longitude }, index) => {
      const coordinates = `lat:${latitude},lng:${longitude}`;
      return locationSelection(`n${index}`, coordinates, stationSelection(coordinates));
    });
    return `query NearbyInventory{${locations.join(' ')}}`;
  }
  throw new NationalPriceError('INVALID_DISCOVERY_KIND');
}

function discoveryScopes(data, task) {
  if (task.kind === 'states') {
    return task.states.map((state, i) => {
      const location = data?.[`s${i}`];
      return { state, location, rows: location?.stations };
    });
  }
  if (task.kind === 'brands' || task.kind === 'fuels') {
    const isBrand = task.kind === 'brands';
    const ids = isBrand ? task.brandIds : task.fuelIds;
    return ids.map((id, i) => ({
      state: task.state,
      [isBrand ? 'brandId' : 'fuelId']: id,
      location: data?.scope,
      rows: data?.scope?.[`s${i}`],
    }));
  }
  const points = task.points || [{ latitude: task.latitude, longitude: task.longitude }];
  return points.map((requestedCenter, i) => {
    const location = data?.[`n${i}`];
    return { state: task.state, requestedCenter, location, rows: location?.stations };
  });
}

export function normalizeDiscovery(data, task, executionRegion) {
  const scopes = discoveryScopes(data, task);
  return {
    task,
    executionRegion,
    observedAt: new Date().toISOString(),
    scopes: scopes.map(({ state, brandId, fuelId, requestedCenter, location, rows }) => {
      if (!location || !Number.isSafeInteger(rows?.count) || rows.count < 0 || !Array.isArray(rows.results))
        throw new NationalPriceError('DISCOVERY_SCHEMA_ERROR');
      const ids = new Set();
      for (const s of rows.results) {
        if (
          !/^\d{1,12}$/.test(s.id) ||
          ids.has(s.id) ||
          !Number.isFinite(s.latitude) ||
          !Number.isFinite(s.longitude)
        )
          throw new NationalPriceError('DISCOVERY_ID_OR_GEOMETRY_ERROR');
        ids.add(s.id);
      }
      return {
        state,
        ...(brandId !== undefined ? { brandId } : {}),
        ...(fuelId !== undefined ? { fuelId } : {}),
        ...(requestedCenter ? { requestedCenter } : {}),
        reportedCount: rows.count,
        returnedCount: ids.size,
        fullResponse: ids.size === rows.count,
        scopeMatches:
          String(location.countryCode).toUpperCase() === 'US' &&
          String(location.regionCode).toUpperCase() === state,
        location: {
          displayName: location.displayName,
          countryCode: location.countryCode,
          regionCode: location.regionCode,
          latitude: location.latitude,
          longitude: location.longitude,
        },
        stations: rows.results,
      };
    }),
  };
}

export async function fetchDiscovery(task, executionRegion, { csrf, fetchImpl = fetch } = {}) {
  const query = discoveryQuery(task, executionRegion);
  const started = performance.now();
  const { url, headers } = buildGasBuddyGraphQLRequest({ latitude: 0, longitude: 0 });
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { ...headers, ...(csrf ? { gbcsrf: csrf } : {}) },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(25000),
  });
  const responseEvidence = providerResponseEvidence(response, performance.now() - started);
  const bytes = await readNationalResponse(response, responseEvidence, 8_000_000, 'DISCOVERY_BODY_TOO_LARGE');
  const payload = JSON.parse(new TextDecoder().decode(bytes));
  responseEvidence.decodedBodyBytes = bytes.byteLength;
  responseEvidence.fullElapsedMs = Math.round(performance.now() - started);
  if (payload.errors?.length) {
    const error = new NationalPriceError('DISCOVERY_GRAPHQL_ERROR');
    error.responseEvidence = {
      ...responseEvidence,
      graphqlErrors: payload.errors.map((e) => String(e.message).slice(0, 500)).slice(0, 10),
    };
    throw error;
  }
  return { ...normalizeDiscovery(payload.data, task, executionRegion), responseEvidence };
}

export async function collectDiscovery({ db, executionRegion, csrf, fetchSnapshot = fetchDiscovery }) {
  const claim = await db.rpc('claim_fuel_discovery_job', { p_region: executionRegion });
  if (claim.error) {
    console.error('Discovery claim failed', { code: claim.error.code, message: claim.error.message });
    const error = new NationalPriceError('DISCOVERY_CLAIM_FAILED');
    error.databaseCode = claim.error.code;
    throw error;
  }
  const job = claim.data?.[0];
  if (!job) return [];
  try {
    if (job.execution_region !== executionRegion) throw new NationalPriceError('DISCOVERY_REGION_MISMATCH');
    const payload = await fetchSnapshot(job.descriptor, executionRegion, { csrf });
    const saved = await db.rpc('finish_fuel_discovery_job', {
      p_id: job.id,
      p_token: job.lease_token,
      p_payload: payload,
    });
    if (saved.error || !saved.data) throw new NationalPriceError('DISCOVERY_SAVE_FAILED');
    return [
      {
        id: job.id,
        status: 'succeeded',
        scopes: payload.scopes.map((s) => ({
          state: s.state,
          count: s.returnedCount,
          expected: s.reportedCount,
        })),
      },
    ];
  } catch (error) {
    const code = error instanceof NationalPriceError ? error.code : 'DISCOVERY_NETWORK_OR_RUNTIME_ERROR';
    // Diagnostic storage must never prevent the mandatory cooldown write.
    let evidenceSaved;
    if (error.responseEvidence) {
      try {
        const evidence = await db.rpc('record_fuel_discovery_response', {
          p_id: job.id,
          p_token: job.lease_token,
          p_evidence: error.responseEvidence,
        });
        evidenceSaved = !evidence.error && evidence.data === true;
      } catch {
        evidenceSaved = false;
      }
    }
    const failed = await db.rpc('fail_fuel_discovery_job', {
      p_id: job.id,
      p_token: job.lease_token,
      p_code: code,
      p_retry_after_seconds: error.retryAfterSeconds || 0,
    });
    if (failed.error) throw new NationalPriceError('DISCOVERY_FAILURE_SAVE_FAILED');
    return [{ id: job.id, status: 'failed', code, ...(evidenceSaved === false ? { evidenceSaved } : {}) }];
  }
}
