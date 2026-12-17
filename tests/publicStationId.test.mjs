import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePublicStationId, decodePublicStationId } from '../supabase/functions/_shared/publicStationId.mjs';

test('publicStationId round-trips numeric IDs into opaque fu_* tokens without leaking raw IDs', () => {
    for (const raw of ['1', '75', '1001', '194321', '9876543210']) {
        const pub = encodePublicStationId(raw);
        assert.ok(pub.startsWith('fu_'), `expected fu_ prefix for ${raw}, got ${pub}`);
        assert.notEqual(pub, raw);
        assert.equal(pub.includes(raw), false);
        assert.equal(decodePublicStationId(pub), raw);
        // Idempotent re-encoding
        assert.equal(encodePublicStationId(pub), pub);
    }
    // Non-numeric IDs pass through cleanly
    assert.equal(encodePublicStationId('afdc:12345'), 'afdc:12345');
    assert.equal(decodePublicStationId('afdc:12345'), 'afdc:12345');
});
