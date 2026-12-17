<p align="center">
  <img src="./assets/fuelup-icon.png" alt="Fuel Up App Icon" width="64" align="absmiddle" />
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/FuelUp-text-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/FuelUp-text-logo-light.png" />
    <img src="./assets/FuelUp-text-logo-dark.png" alt="Fuel Up Logo" width="220" align="absmiddle" />
  </picture>
</p>

<p align="center">
  Native iOS-first gas discovery focused on one thing:
  <br />
  <strong>the fastest, closest, cheapest fuel price near you.</strong>
</p>

<p align="center">
  <img alt="Expo" src="https://img.shields.io/badge/Expo-55-111111?logo=expo&logoColor=white" />
  <img alt="React Native" src="https://img.shields.io/badge/React%20Native-0.83-20232A?logo=react&logoColor=61DAFB" />
  <img alt="iOS First" src="https://img.shields.io/badge/Design-iOS%20First-0A84FF?logo=apple&logoColor=white" />
  <img alt="Liquid Glass" src="https://img.shields.io/badge/UI-Liquid%20Glass-4B5563" />
</p>

## Development

Fuel Up uses Expo 55, React Native 0.83 and Expo Router. The production iOS Home tab uses native MapKit, with Swift map code in `modules/fuel-up-map-kit-routing/`. As of `1.0.6`, nearby prices, instant pre-bundled Trends, memberships, telemetry, driving research, health checks and remote runtime config are served from the $0/month [Cloudflare Workers + R2 backend](cloudflare/fuel-api/README.md) (with hourly dual-write sync from the legacy Supabase collector during transition). [Gas price service](FuelApiAggregation.md)

Use Node.js 22 and npm to run the app and its test suites. Native iOS development requires Xcode and an iOS 26 or later simulator. From a fresh checkout, install dependencies and build the local native app:

```sh
npm ci
npx expo run:ios
```

With the native app already installed, `npm run ios:sim` starts the Expo development server and opens the simulator. Physical-device Release build and installation instructions are in the [project guide](Agents.md#physical-iphone-build-and-installation).

## Where to work

| Area | Location |
| --- | --- |
| Routes and native tabs | `app/` |
| Screens, components, state and app services | `src/` |
| Cloudflare Workers + R2 edge API (`1.0.6+` backend) | `cloudflare/fuel-api/` |
| Native modules and iOS build configuration | `modules/`, `plugins/`, `app.json` |
| Legacy Supabase Edge Functions, dual-write sync (`fuel-cloudflare-sync`), shared code and migrations | `supabase/` |
| Collection, diagnostics, research and build tools | `scripts/` |
| Automated tests and native QA harness | `tests/`, `qa/ios/` |
| Current references, research inputs and QA evidence | [docs/](docs/) |
| Previous builds, investigations, screenshots and release records | [Old/](Old/README.md) |

Other entry points include [predictive fueling](PredictiveFuelingBackend.md), [localization](src/localization/README.md) and [database pressure checks](scripts/operations/README.md).

## Tests

| Command | Coverage |
| --- | --- |
| `npm test` | Everyday checks for Home launch, device location, cached prices, reported-price freshness, fuel grades and search radius |
| `npm run test:extended` | Everyday checks plus the previous host suite and price API monitor regression checks |
| `npm run test:fuel-cloud` | Generated module parity, price contracts, cache and repair behavior |
| `npm run test:trends` | Local and national Trends |
| `node --test cloudflare/fuel-api/test/worker.test.mjs tests/remoteConfigDecoupling.test.cjs tests/serviceChecks.test.cjs` | Cloudflare Workers + R2 API, runtime remote config, unified `/v1/health`, and server-driven decoupling |
| `npm run test:predictive` | Predictive fueling, route selection and simulation |
| `npm run test:cluster` | Cluster animation math and the live iOS simulator probe |
| `npm run test:cluster:native` | Native map routing, camera persistence, map launch and cluster lab probes |

The [price API monitor](scripts/price-api-monitor/README.md) starts a Codex repair session when the app’s nearby-price request fails continuously for over a minute.

For cluster split/merge changes, run the default suite and the live cluster gate. The simulator setup, measurements and pass criteria are in the [cluster probe specification](Agents.md#cluster-probe-test-spec). Additional focused commands are in [package.json](package.json).

Private project.
