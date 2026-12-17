// Deterministic, reversible opaque public station ID codec for Fuel Up API responses.
// Ensures public client payloads never expose raw upstream numeric station IDs while
// remaining O(1) reversible on server-side price-watch and alert paths.

const PUBLIC_PREFIX = 'fu_';
const MASK_BIGINT = 0x5A3C9E17B4D2n;
const NUMERIC_ID_RE = /^\d{1,15}$/;
const ENCODED_ID_RE = /^fu_([0-9a-z]{1,20})$/;

function parseBase36BigInt(str) {
    let acc = 0n;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        let digit;
        if (code >= 48 && code <= 57) digit = BigInt(code - 48);
        else if (code >= 97 && code <= 122) digit = BigInt(code - 87);
        else return null;
        acc = acc * 36n + digit;
    }
    return acc;
}

export function encodePublicStationId(rawId) {
    const s = String(rawId ?? '').trim();
    if (!s) return '';
    if (s.startsWith(PUBLIC_PREFIX)) return s;
    if (!NUMERIC_ID_RE.test(s)) return s;
    try {
        const n = BigInt(s);
        const scrambled = n ^ MASK_BIGINT;
        return `${PUBLIC_PREFIX}${scrambled.toString(36)}`;
    } catch {
        return s;
    }
}

export function decodePublicStationId(publicId) {
    const s = String(publicId ?? '').trim();
    if (!s) return '';
    const match = ENCODED_ID_RE.exec(s);
    if (!match) return s;
    const scrambled = parseBase36BigInt(match[1]);
    if (scrambled === null) return s;
    const raw = scrambled ^ MASK_BIGINT;
    return raw >= 0n ? raw.toString(10) : s;
}
