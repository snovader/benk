// The package as its users install it: the packed tarball, installed with npm
// in a project outside the repository, which Node runs without the
// repository's conditions and hooks. `yarn test:consumer` runs it, apart
// from the other tests, after `yarn pack:all`, or in CI on the tarball that
// the Pack job packed, which is the one that a release publishes.
import {
    existsSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { npm, succeed, type Result } from '@snovader/pack';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import type { RunResult } from '@snovader/benk';
import { packedTarball, REPOSITORY } from './tarball.ts';

/** The package's manifest in the repository */
interface Manifest {
    name: string;
    exports: Record<string, { 'benk-dist': string }>;
}

const manifest = JSON.parse(
    readFileSync(join(REPOSITORY, 'package.json'), 'utf8')
) as Manifest;
const subpaths = Object.keys(manifest.exports);
const specifiers = subpaths.map(
    subpath => `${manifest.name}${subpath.slice(1)}`
);

/** A benchmark script, as the README's quick start writes one */
const BENCH_SCRIPT = `import { bench } from '@snovader/benk';

const numbers = Array.from({ length: 100 }, (_, i) => i);

await bench([
    {
        name: 'sum',
        variants: [
            { name: 'loop', run: () => { let sum = 0; for (const x of numbers) sum += x; return sum; } },
            { name: 'reduce', run: () => numbers.reduce((sum, x) => sum + x, 0) }
        ]
    }
]);
`;

/** Options for a short run, whose times don't matter */
const QUICK = ['--sample-ms', '0.01', '--warmup-rounds', '1', '--rounds', '6'];

/**
 * The environment of the consumer's processes: this one's, without the
 * options that run the tests, such as the bundle's condition and the hook
 * that strips types, and without the settings that Yarn gives npm
 */
const ENVIRONMENT = Object.fromEntries(
    Object.entries(process.env).filter(
        ([name]) =>
            !['NODE_OPTIONS', 'NODE_TEST_CONTEXT'].includes(name) &&
            !name.startsWith('npm_')
    )
);

/**
 * The consumer's project, in the system's temporary directory, by its real
 * path, as Node resolves modules, where macOS's leads through a symlink
 */
const consumer = realpathSync(mkdtempSync(join(tmpdir(), 'benk-consumer-')));

afterAll(() => rmSync(consumer, { recursive: true, force: true }));

/**
 * Runs npm in the consumer, to its end, with the consumer's environment. On
 * Windows it's the npm beside Node, as npm.cmd starts only through a shell.
 */
function npmInConsumer(args: string[]): Result {
    return npm(args, { cwd: consumer, env: ENVIRONMENT });
}

/**
 * Creates the consumer, a project of its own that installs the tarball with
 * npm, as a user installs the package, without install scripts
 */
function installConsumer(tarball: string): void {
    writeFileSync(
        join(consumer, 'package.json'),
        `${JSON.stringify({ private: true, type: 'module' })}\n`
    );

    const { status, stdout, stderr } = npmInConsumer([
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        tarball
    ]);
    if (status !== 0) {
        throw new Error(
            `npm install exited with ${status}:\n${stdout}${stderr}`
        );
    }
}

/** Runs Node in the consumer, with plain Node's options, and returns what it printed */
function node(args: string[]): string {
    return succeed(process.execPath, args, { cwd: consumer, env: ENVIRONMENT });
}

/**
 * The path of a command that npm installed in the consumer, from a package's
 * `bin`: a link to its file, or on Windows a script that starts it
 */
function installedCommand(name: string): string {
    const file = process.platform === 'win32' ? `${name}.cmd` : name;

    return join(consumer, 'node_modules', '.bin', file);
}

// In a hook, rather than as the module loads, so that a setup that throws,
// as for a missing tarball, still removes the consumer's directory
beforeAll(() => installConsumer(packedTarball()));

describe('the installed package', () => {
    it("resolves each entry point to its bundle in the consumer's node_modules", () => {
        const resolved = node([
            '--input-type=module',
            '--eval',
            'for (const specifier of process.argv.slice(1)) console.log(import.meta.resolve(specifier));',
            ...specifiers
        ]);

        // Yarn takes the installed exports from publishConfig. Compare them
        // with the targets the bundle's tests use, so a wrong target in
        // publishConfig fails even when the file exists.
        const installed = join(consumer, 'node_modules', manifest.name);
        const bundled = subpaths.map(
            subpath =>
                pathToFileURL(
                    join(installed, manifest.exports[subpath]['benk-dist'])
                ).href
        );
        expect(resolved.trimEnd().split(/\r?\n/)).toStrictEqual(bundled);
    });

    it('exports bench() from the entry points of Node and d8, and the core without it', () => {
        const exported = node([
            '--input-type=module',
            '--eval',
            'for (const specifier of process.argv.slice(1)) console.log(specifier, typeof (await import(specifier)).bench);',
            ...specifiers
        ]);

        const types = exported.trimEnd().split(/\r?\n/);
        expect(types).toContain('@snovader/benk function');
        expect(types).toContain('@snovader/benk/core undefined');
        expect(types).toContain('@snovader/benk/d8 function');
    });

    it('runs a benchmark script, from the bundle, which leaves the process as it was', () => {
        writeFileSync(join(consumer, 'bench.js'), BENCH_SCRIPT);

        const output = node(['bench.js', ...QUICK, '--json', '-']);
        const result = JSON.parse(output) as RunResult;

        expect(result.groups.map(group => group.name)).toStrictEqual(['sum']);
        expect(
            result.groups[0].variants.map(variant => variant.name)
        ).toStrictEqual(['loop', 'reduce', 'loop A/A']);
        expect(result.runtime.processState).toStrictEqual([]);
    });

    it('runs benk-d8 as a command, which says what it needs', () => {
        // `npm exec` runs a command that's installed globally where the
        // consumer has none, so a tarball without its `bin` would pass
        expect(existsSync(installedCommand('benk-d8'))).toBe(true);

        const { status, stdout, stderr } = npmInConsumer([
            'exec',
            '--offline',
            '--no',
            '--',
            'benk-d8'
        ]);

        expect(stdout).toBe('');
        expect(stderr.trimEnd()).toBe(
            'benk-d8: TypeError: Expected a script to run in d8, as benk-d8 bench.mjs -- --v8-report, got none'
        );
        expect(status).toBe(1);
    });
});
