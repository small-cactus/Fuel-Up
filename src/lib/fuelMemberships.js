// Access eligibility only: never subtract an assumed membership discount from prices.
// Membership catalog and matching patterns can be updated on the fly via GET /v1/config.
import { getRemoteConfig } from './remoteConfig.js';

export const FUEL_MEMBERSHIPS = [
    { id: 'costco', label: 'Costco' },
    { id: 'sams', label: "Sam’s Club" },
    { id: 'bjs', label: "BJ’s Wholesale Club" },
    { id: 'walmart-plus', label: 'Walmart+', detail: 'Includes Sam’s Club gas access' },
];

const DEFAULT_CATALOG = [
    { id: 'costco', label: 'Costco', patterns: ['^costco(?:\\s|$)'] },
    { id: 'sams', label: "Sam’s Club", patterns: ['^sams\\s+club(?:\\s|$)'] },
    { id: 'bjs', label: "BJ’s Wholesale Club", patterns: ['^bjs(?:\\s+(?:wholesale(?:\\s+club)?|gas|fuel))?$'] },
    { id: 'walmart-plus', label: 'Walmart+', detail: 'Includes Sam’s Club gas access', grants: ['sams'] },
];

export function getFuelMembershipsCatalog() {
    const remoteCatalog = getRemoteConfig()?.memberships?.catalog;
    return Array.isArray(remoteCatalog) && remoteCatalog.length > 0 ? remoteCatalog : DEFAULT_CATALOG;
}

export function normalizeFuelMemberships(values) {
    const valid = new Set(getFuelMembershipsCatalog().map(item => item.id));
    return [...new Set((Array.isArray(values) ? values : []).filter(id => valid.has(id)))].sort();
}

function compilePatterns(patterns) {
    if (!Array.isArray(patterns)) return [];
    const compiled = [];
    for (const raw of patterns) {
        try { compiled.push(new RegExp(String(raw), 'i')); } catch { /* ignore invalid remote regex */ }
    }
    return compiled;
}

export function requiredFuelMembership(quote) {
    const catalog = getFuelMembershipsCatalog();
    const names = [quote?.stationName, quote?.name, ...(quote?.brandNames || [])];
    for (const value of names) {
        const name = String(value || '').normalize('NFKC').toLowerCase().replace(/[’']/g, '').trim();
        if (!name) continue;
        for (const item of catalog) {
            const regexes = compilePatterns(item.patterns);
            if (regexes.some(re => re.test(name))) return item.id;
        }
    }
    return null;
}

export function canUseFuelStation(quote, memberships = []) {
    const required = requiredFuelMembership(quote);
    if (!required) return true;
    if (memberships.includes(required)) return true;
    const catalog = getFuelMembershipsCatalog();
    return catalog.some(item => memberships.includes(item.id) && Array.isArray(item.grants) && item.grants.includes(required));
}
