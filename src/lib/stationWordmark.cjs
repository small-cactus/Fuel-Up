// Keep the match exact. A nearby independent can share the first word of a chain's name.
const catalog = require('../../assets/station-wordmarks.json');

function brandKey(name) {
    return typeof name === 'string'
        ? name.normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
        : '';
}

const byName = new Map();
for (const [id, names] of Object.entries(catalog)) {
    for (const name of names) byName.set(brandKey(name), id);
}

function stationWordmark(station) {
    if (!station) return null;
    const name = typeof station.name === 'string' ? station.name : station.stationName;
    const exact = byName.get(brandKey(name));
    if (exact) return exact;
    for (const brand of Array.isArray(station.brandNames) ? station.brandNames : []) {
        const id = byName.get(brandKey(brand));
        if (id) return id;
    }
    if (typeof name !== 'string') return null;
    // Strip only identifiers that describe a branch of the same business.
    const branch = name.replace(/\s*(?:#|\bstore\s+#?)\s*\d+\s*$/i, '').trim()
        .replace(/\s+(?:gas station|fuel cent(?:er|re))$/i, '');
    return byName.get(brandKey(branch)) || null;
}

module.exports = { stationWordmark, brandKey };
