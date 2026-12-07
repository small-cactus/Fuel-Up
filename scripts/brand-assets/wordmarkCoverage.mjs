import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { stationWordmark } from '../../src/lib/stationWordmark.cjs';

function readSnapshot(path) {
    const data = readFileSync(new URL(path, import.meta.url));
    return JSON.parse(path.endsWith('.gz') ? gunzipSync(data) : data);
}

function nationalCoverage() {
    const inventory = readSnapshot('../../docs/ui/brand-assets/inventory-brands.json');
    const groups = inventory.brands.map(group => {
        const brandNames = group.brands.map(brand => brand.name);
        return { station: { name: brandNames[0], brandNames }, count: group.stations, label: brandNames.join(' / ') };
    });
    return { observedAt: inventory.observedAt, total: inventory.stationCount, groups };
}

function stateNameCoverage(code) {
    const catalog = readSnapshot('../../docs/research/2026-09-30-national-prices/verified-catalog.json.gz');
    const region = catalog.regions.find(region => region.code === code);
    if (!region) throw new Error(`Unknown inventory region: ${code}`);
    const geography = readSnapshot('../../docs/research/2026-10-04-prospective-model/static-geography.json.gz');
    const names = new Map(geography.map(row => [String(row.station_id), row.name]));
    const groups = region.ids.map(id => {
        const name = names.get(String(id));
        return { station: { name }, count: 1, label: name };
    });
    return { observedAt: region.observedAt, total: groups.length, groups };
}

const stateIndex = process.argv.indexOf('--state');
const { observedAt, total, groups } = stateIndex === -1
    ? nationalCoverage() : stateNameCoverage(process.argv[stateIndex + 1]?.toUpperCase());
const unresolved = new Map();
let matched = 0;
for (const { station, count, label } of groups) {
    if (stationWordmark(station)) {
        matched += count;
    } else {
        const identity = label || '(unnamed)';
        unresolved.set(identity, (unresolved.get(identity) || 0) + count);
    }
}
console.log(JSON.stringify({
    observedAt,
    total,
    matched,
    remaining: total - matched,
    unmatchedNames: Object.fromEntries([...unresolved].sort((a, b) => b[1] - a[1])
        .slice(0, process.argv.includes('--all') ? undefined : 30)),
}, null, 2));
