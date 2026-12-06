const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const babel = require('@babel/core');

// Cache the compiled text only. Each load still evaluates a new module with its own mocks.
const transforms = new Map();

function compiledSource(filename) {
    const source = fs.readFileSync(filename, 'utf8');
    const previous = transforms.get(filename);
    if (previous?.source === source) return previous.code;

    const { code } = babel.transformSync(source, {
        filename, babelrc: false, configFile: false,
        presets: [['@babel/preset-react', { runtime: 'automatic' }]],
        plugins: ['@babel/plugin-transform-modules-commonjs'],
    });
    transforms.set(filename, { source, code });
    return code;
}

module.exports = function loadComponent(file, mocks) {
    const filename = path.resolve(file);
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    const originalRequire = loaded.require.bind(loaded);
    // Native app-language resolution is unavailable in Node. Existing component
    // tests run in English; individual localization tests can override this seam.
    const { translate, formatRelativeTime } = require('../../src/localization/core.cjs');
    const localization = { t: (key, values) => translate({}, 'en', key, values), language: 'en', languageName: 'English', relativeTime: (time, now) => formatRelativeTime({}, 'en', time, now) };
    loaded.require = name => /\.(png|jpg|mp4)$/.test(name) ? 1 : Object.hasOwn(mocks, name) ? mocks[name] : /\/localization$/.test(name) ? localization : originalRequire(name);
    loaded._compile(compiledSource(filename), filename);
    return loaded.exports;
};
