// Local ownership metadata only. Never send this tag to a remote service.
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
module.exports = function jobTag(purpose) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(purpose)) throw new Error('Invalid job purpose');
    let tags = {};
    try { tags = JSON.parse(readFileSync(join(homedir(), '.config/fuelup/background-jobs.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const tag = tags[purpose] || `v1:unknown:unknown:fuelup:${purpose}`;
    if (!/^v1:[a-z0-9-]+:[a-z0-9-]+:fuelup:[a-z0-9-]+$/.test(tag) || tag.split(':')[4] !== purpose) {
        throw new Error('Invalid local job tag');
    }
    return tag;
};
