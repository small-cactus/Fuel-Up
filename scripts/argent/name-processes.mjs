// Keep project-owned Argent processes identifiable in Activity Monitor and ps.
// Called by the existing postinstall patch hook; safe to apply repeatedly.
import { cp, readFile, writeFile } from 'node:fs/promises';

const entries = [
    ['cli.js', '#!/usr/bin/env node\n', "process.title = process.argv[2] === 'mcp' ? 'fuelup-argent-mcp' : 'fuelup-argent-cli';\n"],
    ['tool-server.cjs', '"use strict";\n', "process.title = 'fuelup-argent-tool-server';\n"],
];

for (const [name, prefix, statement] of entries) {
    const path = new URL(`../../node_modules/@swmansion/argent/dist/${name}`, import.meta.url);
    const source = await readFile(path, 'utf8');
    if (source.startsWith(prefix + statement)) continue;
    if (!source.startsWith(prefix)) throw new Error(`Unexpected Argent entry point: ${name}`);
    await writeFile(path, prefix + statement + source.slice(prefix.length));
}

await cp(new URL('../background/job-tag.cjs', import.meta.url),
    new URL('../../node_modules/@swmansion/argent/dist/fuelup-job-tag.cjs', import.meta.url));
for (const name of ['cli-cmds.mjs', 'mcp-server.mjs']) {
    const path = new URL(`../../node_modules/@swmansion/argent/dist/${name}`, import.meta.url);
    const source = await readFile(path, 'utf8');
    const original = 'env: buildToolsServerEnv(paths, port, process.env, options)';
    const replacement = "env: { ...buildToolsServerEnv(paths, port, process.env, options), AGENT_JOB_TAG: fuelupJobTag('argent-tool-server') }";
    const header = "import fuelupJobTag from './fuelup-job-tag.cjs';\n";
    if (source.startsWith(header) && source.includes(replacement)) continue;
    if (source.split(original).length !== 2) throw new Error(`Unexpected Argent server launcher: ${name}`);
    await writeFile(path, header + source.replace(original, replacement));
}
