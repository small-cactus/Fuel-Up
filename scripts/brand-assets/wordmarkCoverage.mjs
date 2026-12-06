import { readFileSync } from 'node:fs';
import { stationWordmark } from '../../src/lib/stationWordmark.cjs';

const inventory = JSON.parse(readFileSync(new URL('../../docs/ui/brand-assets/inventory-brands.json', import.meta.url)));
const unresolved = new Map();
let matched = 0;
for (const group of inventory.brands) {
    const brandNames = group.brands.map(brand => brand.name);
    if (stationWordmark({ name: brandNames[0], brandNames })) {
        matched += group.stations;
    } else {
        const identity = brandNames.join(' / ') || '(unnamed)';
        unresolved.set(identity, (unresolved.get(identity) || 0) + group.stations);
    }
}
console.log(JSON.stringify({
    observedAt: inventory.observedAt,
    total: inventory.stationCount,
    matched,
    remaining: inventory.stationCount - matched,
    unmatchedNames: Object.fromEntries([...unresolved].sort((a, b) => b[1] - a[1])
        .slice(0, process.argv.includes('--all') ? undefined : 30)),
}, null, 2));
