const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ios = path.resolve(__dirname, '../modules/fuel-up-map-kit-routing/ios');
const resources = path.join(ios, 'Resources');
const evidence = path.resolve(__dirname, '../docs/ui/brand-assets');
const fuelTypes = ['regular', 'midgrade', 'premium', 'diesel', 'e85'];

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readFuelIcon(name) {
    return fs.readFileSync(path.join(resources, 'FuelIcons.xcassets', `fuel-${name}.imageset/icon.svg`), 'utf8');
}

test('offline brand lookups resolve to the reviewed PNGs and cover every membership', () => {
    const logos = path.join(resources, 'BrandLogos');
    const aliases = readJson(path.join(logos, 'brand-logos.json'));
    const catalog = readJson(path.join(evidence, 'logo-manifest.json'));
    const expected = new Map(catalog.assets.filter(asset => asset.source).map(asset => [
        `${asset.qid}.png`,
        { width: 64, height: 64, sha256: asset.sha256 },
    ]));

    // The October 5 recovery shipped the original Mobil wordmark in commit 4dbe67e.
    // The catalog retains its earlier failed download for provenance.
    const reviewed = readJson(path.join(evidence, 'reviewed-sources.json'));
    assert.equal(reviewed.Q109676002, 'https://www.mobil.com/-/media/feature/wep/wep-navigation/mobil-logo.png');
    expected.set('Q109676002.png', {
        width: 309, height: 93,
        sha256: 'e5f62fe559e1f31e923cda47575847eff0cd8f8e38b7c71a5c5527497c7ff429',
    });
    assert.equal(aliases.mobil, 'Q109676002.png');
    assert.equal(aliases.mobile, aliases.mobil);
    for (const id of ['sams', 'costco', 'bjs', 'walmart-plus']) assert.ok(aliases[id], id);

    const shipped = new Set(fs.readdirSync(logos).filter(file => file.endsWith('.png')));
    assert.deepEqual(new Set(Object.values(aliases)), shipped);
    assert.deepEqual(shipped, new Set(expected.keys()));

    let totalBytes = 0;
    for (const [file, { width, height, sha256 }] of expected) {
        const image = fs.readFileSync(path.join(logos, file));
        assert.equal(image.readUInt32BE(16), width, file);
        assert.equal(image.readUInt32BE(20), height, file);
        assert.equal(createHash('sha256').update(image).digest('hex'), sha256, file);
        totalBytes += image.length;
    }
    assert.ok(totalBytes < 1e9);
});

test('native radius gesture snapping stays inside the same whole-mile settings range', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuelup-radius-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = fs.readFileSync(path.join(ios, 'Onboarding/RadiusSelection.swift'), 'utf8');
    const main = path.join(dir, 'main.swift');
    fs.writeFileSync(main, source + `
assert(RadiusSelection.snap(6.49) == 6)
assert(RadiusSelection.snap(6.51) == 7)
assert(RadiusSelection.scaled(8, by: 2) == 15)
assert(RadiusSelection.scaled(4, by: 0.1) == 2)
assert(RadiusSelection.snap(.nan) == 2)
for n in RadiusSelection.notches { assert(RadiusSelection.snap(Double(n)) == Double(n)) }
`);
    execFileSync('swift', [main], { timeout: 30000 });
});

test('fuel artwork uses standalone vectors and dark mode changes only the silhouette', () => {
    for (const fuel of fuelTypes) {
        const light = readFuelIcon(fuel);
        const dark = readFuelIcon(`${fuel}-dark`);
        assert.match(light, /viewBox="0 0 64 64"/);
        assert.doesNotMatch(light, /<(?:text|image)|href=/);
        assert.match(light, /#34383E/);
        assert.equal(dark, light.replaceAll('#34383E', '#D6DBE3'));
        assert.match(dark, /fill="#20242B"/);
    }
});
