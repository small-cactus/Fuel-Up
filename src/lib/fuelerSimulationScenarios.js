// Station catalogs, route templates and curated driving schedules used by the fueler simulation.

// Station catalog used by all simulated days. Each station is anchored to a
// specific coordinate so the routes can reference them consistently.
const SIM_STATIONS = [
  // Cheap budget stations
  { stationId: 'sim-costco-s', stationName: 'Costco South', brand: 'Costco', latitude: 39.6128, longitude: -104.9872, price: 3.09, distanceMiles: 0 },
  { stationId: 'sim-costco-n', stationName: 'Costco North', brand: 'Costco', latitude: 39.8500, longitude: -104.9900, price: 3.11, distanceMiles: 0 },
  { stationId: 'sim-sams-club', stationName: "Sam's Club Fuel", brand: "Sam's Club", latitude: 39.7000, longitude: -105.0500, price: 3.12, distanceMiles: 0 },

  // Mid-range brands
  { stationId: 'sim-king-soopers-west', stationName: 'King Soopers West', brand: 'King Soopers', latitude: 39.7388, longitude: -105.0827, price: 3.19, distanceMiles: 0 },
  { stationId: 'sim-king-soopers-east', stationName: 'King Soopers East', brand: 'King Soopers', latitude: 39.7400, longitude: -104.9300, price: 3.22, distanceMiles: 0 },
  { stationId: 'sim-maverik-alameda', stationName: 'Maverik Alameda', brand: 'Maverik', latitude: 39.7131, longitude: -105.0169, price: 3.29, distanceMiles: 0 },
  { stationId: 'sim-maverik-havana', stationName: 'Maverik Havana', brand: 'Maverik', latitude: 39.7215, longitude: -104.8734, price: 3.24, distanceMiles: 0 },

  // Premium brands (expensive)
  { stationId: 'sim-shell-downing', stationName: 'Shell Downing', brand: 'Shell', latitude: 39.7385, longitude: -104.9726, price: 3.59, distanceMiles: 0 },
  { stationId: 'sim-shell-broadway', stationName: 'Shell Broadway', brand: 'Shell', latitude: 39.7089, longitude: -104.9876, price: 3.55, distanceMiles: 0 },
  { stationId: 'sim-chevron-speer', stationName: 'Chevron Speer', brand: 'Chevron', latitude: 39.7399, longitude: -104.9938, price: 3.52, distanceMiles: 0 },

  // Highway stations (for road-trip tests)
  { stationId: 'sim-pilot-i70-a', stationName: 'Pilot I-70 (Aurora)', brand: 'Pilot', latitude: 39.7468, longitude: -104.8002, price: 3.49, distanceMiles: 0 },
  { stationId: 'sim-loves-i70-b', stationName: "Love's I-70 (Airpark)", brand: "Love's", latitude: 39.7470, longitude: -104.7300, price: 3.45, distanceMiles: 0 },
  { stationId: 'sim-ta-i70-c', stationName: 'TA I-70 (Bennett)', brand: 'TA', latitude: 39.7500, longitude: -104.4400, price: 3.42, distanceMiles: 0 },
  { stationId: 'sim-sinclair-i70-d', stationName: 'Sinclair I-70 (Limon)', brand: 'Sinclair', latitude: 39.2700, longitude: -103.6900, price: 3.38, distanceMiles: 0 },
];

// Helper: linear interpolation between two points producing waypoints
function interpolate(from, to, count, speedFn) {
  const pts = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    pts.push({
      lat: from.lat + (to.lat - from.lat) * t,
      lon: from.lon + (to.lon - from.lon) * t,
      speedMph: speedFn(t),
    });
  }
  return pts;
}

const HIDDEN_INTENT_BLUEPRINTS = [
  {
    id: 'city-cross-town',
    groundedRouteId: 'weekday-urban-commute',
    scenario: 'city',
    defaultHour: 8,
    dayOfWeek: 2,
    hiddenFuelProbability: 0.38,
    candidateStationIds: ['sim-king-soopers-east', 'sim-chevron-speer'],
    controlPoints: [
      { lat: 39.7385, lon: -105.0700 },
      { lat: 39.7390, lon: -105.0300 },
      { lat: 39.7392, lon: -104.9950 },
      { lat: 39.7400, lon: -104.9360 },
    ],
    speedFns: [() => 27, () => 23, () => 26],
  },
  {
    id: 'south-errand-arc',
    groundedRouteId: 'south-urban-errand',
    scenario: 'city',
    defaultHour: 13,
    dayOfWeek: 4,
    hiddenFuelProbability: 0.08,
    candidateStationIds: ['sim-shell-broadway', 'sim-maverik-alameda'],
    controlPoints: [
      { lat: 39.7050, lon: -105.0600 },
      { lat: 39.7080, lon: -105.0200 },
      { lat: 39.7130, lon: -104.9900 },
      { lat: 39.7180, lon: -104.9300 },
    ],
    speedFns: [() => 24, () => 21, () => 26],
  },
  {
    id: 'north-suburban-run',
    groundedRouteId: 'north-club-run',
    scenario: 'suburban',
    defaultHour: 11,
    dayOfWeek: 6,
    hiddenFuelProbability: 0.30,
    candidateStationIds: ['sim-costco-n', 'sim-sams-club'],
    controlPoints: [
      { lat: 39.8000, lon: -105.0700 },
      { lat: 39.8200, lon: -105.0400 },
      { lat: 39.8400, lon: -105.0100 },
      { lat: 39.8505, lon: -104.9920 },
    ],
    speedFns: [() => 32, () => 30, () => 34],
  },
  {
    id: 'airport-corridor',
    groundedRouteId: 'airport-corridor-run',
    scenario: 'highway',
    defaultHour: 10,
    dayOfWeek: 3,
    hiddenFuelProbability: 0.32,
    candidateStationIds: ['sim-loves-i70-b', 'sim-pilot-i70-a'],
    controlPoints: [
      { lat: 39.7440, lon: -105.0050 },
      { lat: 39.7460, lon: -104.9300 },
      { lat: 39.7470, lon: -104.8200 },
      { lat: 39.7471, lon: -104.7360 },
    ],
    speedFns: [() => 58, () => 64, () => 67],
  },
  {
    id: 'downtown-grid',
    groundedRouteId: 'downtown-grid-hop',
    scenario: 'city_grid',
    defaultHour: 17,
    dayOfWeek: 2,
    hiddenFuelProbability: 0.08,
    candidateStationIds: ['sim-chevron-speer', 'sim-shell-downing'],
    controlPoints: [
      { lat: 39.7500, lon: -105.0150 },
      { lat: 39.7480, lon: -105.0000 },
      { lat: 39.7420, lon: -104.9920 },
      { lat: 39.7410, lon: -104.9940 },
      { lat: 39.7399, lon: -104.9939 },
    ],
    speedFns: [() => 18, () => 14, () => 16, () => 17],
  },
];

const HIDDEN_COMMIT_BLUEPRINTS = [
  {
    id: 'city-turnin-east',
    groundedRouteId: 'weekday-urban-commute',
    scenario: 'city',
    defaultHour: 8,
    dayOfWeek: 2,
    hiddenFuelProbability: 0.42,
    candidateStationIds: ['sim-king-soopers-east'],
    controlPoints: [
      { lat: 39.7385, lon: -105.0700 },
      { lat: 39.7390, lon: -105.0300 },
      { lat: 39.7392, lon: -104.9950 },
      { lat: 39.7400, lon: -104.9450 },
    ],
    speedFns: [() => 27, () => 23, () => 26],
  },
  {
    id: 'suburban-club-turnin',
    groundedRouteId: 'north-club-run',
    scenario: 'suburban',
    defaultHour: 11,
    dayOfWeek: 6,
    hiddenFuelProbability: 0.34,
    candidateStationIds: ['sim-costco-n'],
    controlPoints: [
      { lat: 39.8000, lon: -105.0700 },
      { lat: 39.8200, lon: -105.0400 },
      { lat: 39.8400, lon: -105.0100 },
      { lat: 39.8550, lon: -104.9550 },
    ],
    speedFns: [() => 32, () => 30, () => 34],
  },
  {
    id: 'highway-loves-turnin',
    groundedRouteId: 'airport-corridor-run',
    scenario: 'highway',
    defaultHour: 10,
    dayOfWeek: 3,
    hiddenFuelProbability: 0.36,
    candidateStationIds: ['sim-loves-i70-b'],
    controlPoints: [
      { lat: 39.7440, lon: -105.0050 },
      { lat: 39.7460, lon: -104.9300 },
      { lat: 39.7470, lon: -104.8200 },
      { lat: 39.7480, lon: -104.6900 },
    ],
    speedFns: [() => 58, () => 64, () => 67],
  },
  {
    id: 'grid-chevron-turnin',
    groundedRouteId: 'downtown-grid-hop',
    scenario: 'city_grid',
    defaultHour: 17,
    dayOfWeek: 2,
    hiddenFuelProbability: 0.16,
    candidateStationIds: ['sim-chevron-speer'],
    controlPoints: [
      { lat: 39.7500, lon: -105.0150 },
      { lat: 39.7480, lon: -105.0000 },
      { lat: 39.7420, lon: -104.9920 },
      { lat: 39.7370, lon: -104.9780 },
      { lat: 39.7310, lon: -104.9650 },
    ],
    speedFns: [() => 18, () => 14, () => 16, () => 17],
  },
];

const REALISTIC_ROUTE_TEMPLATES = [
  {
    id: 'weekday-urban-commute',
    scenario: 'city',
    purpose: 'commute',
    defaultHour: 8,
    weekdayWeight: 0.28,
    weekendWeight: 0.04,
    candidateStationIds: ['sim-king-soopers-east', 'sim-chevron-speer', 'sim-shell-downing'],
    controlPoints: [
      { lat: 39.7385, lon: -105.0700 },
      { lat: 39.7390, lon: -105.0300 },
      { lat: 39.7392, lon: -104.9950 },
      { lat: 39.7400, lon: -104.9360 },
    ],
    speedFns: [() => 27, () => 23, () => 26],
  },
  {
    id: 'south-urban-errand',
    scenario: 'city',
    purpose: 'errand',
    defaultHour: 13,
    weekdayWeight: 0.12,
    weekendWeight: 0.16,
    candidateStationIds: ['sim-maverik-alameda', 'sim-shell-broadway', 'sim-chevron-speer'],
    controlPoints: [
      { lat: 39.7050, lon: -105.0600 },
      { lat: 39.7080, lon: -105.0200 },
      { lat: 39.7130, lon: -104.9900 },
      { lat: 39.7180, lon: -104.9300 },
    ],
    speedFns: [() => 24, () => 21, () => 26],
  },
  {
    id: 'north-club-run',
    groundedRouteId: 'north-club-run',
    scenario: 'suburban',
    purpose: 'shopping',
    defaultHour: 11,
    weekdayWeight: 0.08,
    weekendWeight: 0.28,
    candidateStationIds: ['sim-costco-n', 'sim-sams-club', 'sim-king-soopers-east'],
    controlPoints: [
      { lat: 39.8000, lon: -105.0700 },
      { lat: 39.8200, lon: -105.0400 },
      { lat: 39.8400, lon: -105.0100 },
      { lat: 39.8550, lon: -104.9550 },
    ],
    speedFns: [() => 32, () => 30, () => 34],
  },
  {
    id: 'airport-corridor-run',
    scenario: 'highway',
    purpose: 'airport',
    defaultHour: 10,
    weekdayWeight: 0.11,
    weekendWeight: 0.06,
    candidateStationIds: ['sim-loves-i70-b', 'sim-pilot-i70-a', 'sim-ta-i70-c'],
    controlPoints: [
      { lat: 39.7440, lon: -105.0050 },
      { lat: 39.7460, lon: -104.9300 },
      { lat: 39.7470, lon: -104.8200 },
      { lat: 39.7471, lon: -104.7360 },
    ],
    speedFns: [() => 58, () => 64, () => 67],
  },
  {
    id: 'weekend-roadtrip-outbound',
    scenario: 'highway',
    purpose: 'roadtrip',
    defaultHour: 9,
    weekdayWeight: 0.03,
    weekendWeight: 0.14,
    candidateStationIds: ['sim-loves-i70-b', 'sim-ta-i70-c', 'sim-sinclair-i70-d'],
    controlPoints: [
      { lat: 39.7440, lon: -105.0050 },
      { lat: 39.7460, lon: -104.9000 },
      { lat: 39.7480, lon: -104.7000 },
      { lat: 39.7500, lon: -104.4300 },
    ],
    speedFns: [() => 58, () => 66, () => 69],
  },
  {
    id: 'downtown-grid-hop',
    scenario: 'city_grid',
    purpose: 'city_grid',
    defaultHour: 17,
    weekdayWeight: 0.20,
    weekendWeight: 0.06,
    candidateStationIds: ['sim-chevron-speer', 'sim-shell-downing', 'sim-king-soopers-east'],
    controlPoints: [
      { lat: 39.7500, lon: -105.0150 },
      { lat: 39.7480, lon: -105.0000 },
      { lat: 39.7420, lon: -104.9920 },
      { lat: 39.7370, lon: -104.9780 },
      { lat: 39.7310, lon: -104.9650 },
    ],
    speedFns: [() => 18, () => 14, () => 16, () => 17],
  },
  {
    id: 'weekday-return-commute',
    scenario: 'city',
    purpose: 'commute_return',
    defaultHour: 18,
    weekdayWeight: 0.22,
    weekendWeight: 0.02,
    candidateStationIds: ['sim-shell-downing', 'sim-king-soopers-west', 'sim-chevron-speer'],
    controlPoints: [
      { lat: 39.7400, lon: -104.9360 },
      { lat: 39.7392, lon: -104.9950 },
      { lat: 39.7390, lon: -105.0300 },
      { lat: 39.7385, lon: -105.0700 },
    ],
    speedFns: [() => 24, () => 21, () => 26],
  },
  {
    id: 'suburban-school-pickup',
    scenario: 'suburban',
    purpose: 'pickup',
    defaultHour: 15,
    weekdayWeight: 0.15,
    weekendWeight: 0.02,
    candidateStationIds: ['sim-costco-s', 'sim-king-soopers-west', 'sim-shell-broadway'],
    controlPoints: [
      { lat: 39.7050, lon: -105.0200 },
      { lat: 39.6900, lon: -105.0000 },
      { lat: 39.6700, lon: -104.9920 },
      { lat: 39.6400, lon: -104.9880 },
    ],
    speedFns: [() => 27, () => 23, () => 25],
  },
  {
    id: 'late-night-social-hop',
    scenario: 'city',
    purpose: 'social',
    defaultHour: 21,
    weekdayWeight: 0.05,
    weekendWeight: 0.10,
    candidateStationIds: ['sim-shell-downing', 'sim-chevron-speer', 'sim-maverik-alameda'],
    controlPoints: [
      { lat: 39.7300, lon: -105.0200 },
      { lat: 39.7360, lon: -105.0000 },
      { lat: 39.7420, lon: -104.9840 },
      { lat: 39.7480, lon: -104.9700 },
    ],
    speedFns: [() => 22, () => 26, () => 29],
  },
  {
    id: 'weekend-roadtrip-return',
    scenario: 'highway',
    purpose: 'roadtrip_return',
    defaultHour: 16,
    weekdayWeight: 0.01,
    weekendWeight: 0.10,
    candidateStationIds: ['sim-ta-i70-c', 'sim-loves-i70-b', 'sim-pilot-i70-a'],
    controlPoints: [
      { lat: 39.7500, lon: -104.4300 },
      { lat: 39.7480, lon: -104.7000 },
      { lat: 39.7460, lon: -104.9000 },
      { lat: 39.7440, lon: -105.0050 },
    ],
    speedFns: [() => 69, () => 66, () => 58],
  },
];

const REALISTIC_COHORT_ARCHETYPES = [
  { id: 'office_commuter', weight: 0.24, workMode: 'office', familyLoad: 0.25, urbanBias: 0.74, highwayBias: 0.18, nightShare: 0.10 },
  { id: 'hybrid_parent', weight: 0.20, workMode: 'hybrid', familyLoad: 0.78, urbanBias: 0.48, highwayBias: 0.20, nightShare: 0.05 },
  { id: 'suburban_value_shopper', weight: 0.16, workMode: 'local', familyLoad: 0.42, urbanBias: 0.32, highwayBias: 0.12, nightShare: 0.08 },
  { id: 'field_worker', weight: 0.14, workMode: 'mobile', familyLoad: 0.18, urbanBias: 0.22, highwayBias: 0.46, nightShare: 0.12 },
  { id: 'weekend_roadtripper', weight: 0.10, workMode: 'office', familyLoad: 0.28, urbanBias: 0.20, highwayBias: 0.58, nightShare: 0.18 },
  { id: 'student_night_driver', weight: 0.08, workMode: 'student', familyLoad: 0.06, urbanBias: 0.68, highwayBias: 0.10, nightShare: 0.34 },
  { id: 'remote_worker', weight: 0.08, workMode: 'remote', familyLoad: 0.22, urbanBias: 0.34, highwayBias: 0.08, nightShare: 0.12 },
];

// Helper: build a morning commute route from home to work, passing by the
// driver's usual Shell. If `withStop` is true, the driver actually stops at
// Shell at the end; otherwise they continue past it.
function commuterMorning(stationId, withStop) {
  // Home at (39.7385, -105.0600), work at (39.7385, -104.9400), Shell at (39.7385, -104.9726)
  const waypoints = interpolate(
    { lat: 39.7385, lon: -105.0600 },
    { lat: 39.7385, lon: -104.9400 },
    12,
    (t) => (t > 0.7 && withStop ? Math.max(10, 30 - (t - 0.7) * 60) : 28),
  );
  // If withStop, the last waypoint snaps to the actual Shell location.
  if (withStop) {
    waypoints[waypoints.length - 2] = { lat: 39.7385, lon: -104.9726, speedMph: 10 };
    waypoints[waypoints.length - 1] = { lat: 39.7385, lon: -104.9720, speedMph: 6 };
  }
  return {
    id: `commuter-morning-${withStop ? 'stop' : 'drive'}`,
    destinationStationId: withStop ? stationId : null,
    recommendationStationId: 'sim-king-soopers-east',
    expectsTrigger: true, // always expect a predictive trigger (even for non-stops, we want to surface the cheaper alternative)
    waypoints,
    overrideTime: { hour: 7, dayOfWeek: 2 },
    scenario: 'city',
  };
}

// Helper: build an evening commute (reverse direction) passing by Shell
function commuterEvening(stationId) {
  const waypoints = interpolate(
    { lat: 39.7385, lon: -104.9400 },
    { lat: 39.7385, lon: -105.0600 },
    12,
    () => 28,
  );
  return {
    id: 'commuter-evening',
    destinationStationId: null,
    expectsTrigger: false,
    waypoints,
    overrideTime: { hour: 18, dayOfWeek: 2 },
    scenario: 'city',
  };
}

// Helper: weekend Costco bulk trip route
function weekendCostcoTrip() {
  const waypoints = interpolate(
    { lat: 39.7000, lon: -104.9800 },
    { lat: 39.6128, lon: -104.9872 },
    14,
    (t) => Math.max(10, 30 - t * 15),
  );
  return {
    id: 'weekend-costco',
    destinationStationId: 'sim-costco-s',
    recommendationStationId: 'sim-costco-s',
    expectsTrigger: true,
    waypoints,
    overrideTime: { hour: 10, dayOfWeek: 6 },
    scenario: 'city',
  };
}

// Helper: I-70 road trip (3+ hour highway drive)
// The driver starts in Denver and heads east toward Kansas. Over the course
// of the drive they pass multiple I-70 highway stations. Tank starts fairly
// full but gradually runs low — the engine should fire at the RIGHT station
// as urgency increases.
function longRoadTrip(distanceKm = 200) {
  // Start at Denver, heading east on I-70.
  const start = { lat: 39.7468, lon: -104.9900 };
  const end = { lat: 39.7500, lon: -103.6500 }; // ~200 km east
  const waypoints = interpolate(start, end, 40, () => 68); // 68 mph highway
  return {
    id: `roadtrip-${distanceKm}km`,
    destinationStationId: 'sim-loves-i70-b', // the "best" price station on path
    recommendationStationId: 'sim-loves-i70-b',
    expectsTrigger: true,
    waypoints,
    scenario: 'highway',
  };
}

// Helper: empty urban drive (no shopping, no commute) — should NOT trigger.
function leisureDrive() {
  const waypoints = interpolate(
    { lat: 39.7200, lon: -104.9800 },
    { lat: 39.7200, lon: -104.9200 },
    10,
    () => 22,
  );
  return {
    id: 'leisure-drive',
    destinationStationId: null,
    recommendationStationId: null,
    expectsTrigger: false,
    waypoints,
    overrideTime: { hour: 14, dayOfWeek: 3 },
    scenario: 'city',
  };
}

// Helper: pre-stop trajectory — driver 4km out from their usual Shell,
// heading straight for it. This is the early-warning scenario.
function earlyWarningCommute() {
  const waypoints = interpolate(
    { lat: 39.7385, lon: -105.0200 },
    { lat: 39.7385, lon: -104.9726 },
    10,
    (t) => Math.max(18, 30 - t * 6),
  );
  return {
    id: 'early-warning-commute',
    destinationStationId: 'sim-shell-downing',
    recommendationStationId: 'sim-king-soopers-east',
    expectsTrigger: true,
    waypoints,
    overrideTime: { hour: 7, dayOfWeek: 3 },
    scenario: 'city',
  };
}

/**
 * Build a 21-day schedule for a fueler archetype. Each day returns:
 *   { day, dayOfWeek, hour, route, tankState, expectsAction, reasoning }
 *
 * The scheduler decides when the user actually fills up (based on tank state)
 * — driving simulates the natural day-to-day usage pattern.
 */
function buildCommuterSchedule() {
  const schedule = [];
  for (let day = 0; day < 21; day++) {
    const dow = (day + 1) % 7; // start on a Tuesday
    const isWeekend = dow === 0 || dow === 6;
    if (isWeekend) {
      // Weekend: maybe a leisure drive
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 14,
        route: { ...leisureDrive(), overrideTime: { hour: 14, dayOfWeek: dow } },
        scenario: 'weekend',
        // On ~ every 7th day the commuter fills up at Shell at the weekend too
        willStop: day === 6 || day === 13,
      });
    } else {
      // Weekday morning commute
      // They stop at Shell every 3-4 days when tank is low enough
      const willStop = day % 4 === 3;
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 7,
        route: commuterMorning('sim-shell-downing', willStop),
        scenario: 'weekday-morning',
        willStop,
      });
    }
  }
  return schedule;
}

function buildRoadTripperSchedule() {
  const schedule = [];
  for (let day = 0; day < 21; day++) {
    const dow = (day + 1) % 7;
    // Road trippers hit the road every 2-3 days
    if (day % 3 === 2) {
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 10,
        route: longRoadTrip(200),
        scenario: 'roadtrip',
        willStop: true,
      });
    } else {
      // Leisure in town
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 14,
        route: { ...leisureDrive(), overrideTime: { hour: 14, dayOfWeek: dow } },
        scenario: 'city',
        willStop: false,
      });
    }
  }
  return schedule;
}

function buildWeekendShopperSchedule() {
  const schedule = [];
  for (let day = 0; day < 21; day++) {
    const dow = (day + 1) % 7;
    const isSaturday = dow === 6;
    if (isSaturday) {
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 10,
        route: weekendCostcoTrip(),
        scenario: 'costco-trip',
        willStop: true,
      });
    } else {
      // Weekday leisure drives, no fueling
      schedule.push({
        day,
        dayOfWeek: dow,
        hour: 14,
        route: { ...leisureDrive(), overrideTime: { hour: 14, dayOfWeek: dow } },
        scenario: 'city',
        willStop: false,
      });
    }
  }
  return schedule;
}

function buildRandomDriverSchedule() {
  const schedule = [];
  // No pattern — occasionally stops at various stations
  for (let day = 0; day < 21; day++) {
    const dow = (day + 1) % 7;
    const route = day % 3 === 0
      ? commuterMorning('sim-king-soopers-east', day % 6 === 3)
      : leisureDrive();
    schedule.push({
      day,
      dayOfWeek: dow,
      hour: day % 3 === 0 ? 8 : 14,
      route: { ...route, overrideTime: { hour: day % 3 === 0 ? 8 : 14, dayOfWeek: dow } },
      scenario: day % 3 === 0 ? 'weekday-morning' : 'city',
      willStop: day % 6 === 3,
    });
  }
  return schedule;
}

const SCHEDULES = {
  commuter: buildCommuterSchedule,
  road_tripper: buildRoadTripperSchedule,
  weekend_shopper: buildWeekendShopperSchedule,
  random_driver: buildRandomDriverSchedule,
};

module.exports = {
  SIM_STATIONS,
  HIDDEN_INTENT_BLUEPRINTS,
  HIDDEN_COMMIT_BLUEPRINTS,
  REALISTIC_ROUTE_TEMPLATES,
  REALISTIC_COHORT_ARCHETYPES,
  interpolate,
  commuterMorning,
  commuterEvening,
  weekendCostcoTrip,
  longRoadTrip,
  leisureDrive,
  earlyWarningCommute,
  buildCommuterSchedule,
  buildRoadTripperSchedule,
  buildWeekendShopperSchedule,
  buildRandomDriverSchedule,
  SCHEDULES,
};
