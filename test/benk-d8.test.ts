// benk-d8, the command that runs a benchmark script in d8 from Node, run as
// a user runs it: its source, or the bundle that `yarn test:dist` tests. The
// tests of its command line, and of a d8 that isn't there, run everywhere.
// The tests of what it does with d8's output run `fake-d8.ts` in d8's place,
// through a shell script, which Windows can't run, so they're skipped there.
// The tests in d8 itself need `d8` on the PATH, as `brew install v8` puts
// it, and are skipped without it, as in CI. Times vary, so they check only
// what doesn't.
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect } from 'hypotes';
import { fc, it } from 'hypotes/fast-check';
import { build } from 'rolldown';
import { parseOptions, type RunResult } from '@snovader/benk';
import { TRACE_FLAGS } from '#source/node/traced-run';
import { expectClose, expectPresent } from './expectations.ts';
import { BENCH, D8_BUNDLE, D8_VERSION, REPOSITORY } from './v8-fixtures.ts';

/**
 * benk-d8's entry point, beside `@snovader/benk`'s, as the tests run the
 * package: its source, or its bundle
 */
const BENK_D8 = fileURLToPath(
    new URL(
        import.meta.resolve('@snovader/benk').endsWith('.ts') ? 'benk-d8.ts' : 'benk-d8.js',
        import.meta.resolve('@snovader/benk')
    )
);

/** The builds of the tests of a comparison, from the repository's directory */
const BUILD_BASE = join('test', 'fixtures', 'builds', 'base.ts');
const BUILD_HEAD = join('test', 'fixtures', 'builds', 'head.ts');

/** What a run of benk-d8 wrote, and its exit code */
interface CommandRun {
    status: number;
    stdout: string;
    stderr: string;
}

/**
 * Runs benk-d8 with the arguments, from the repository's directory, as the
 * package's scripts run the tests
 */
async function runCommand(args: string[], env: NodeJS.ProcessEnv = {}): Promise<CommandRun> {
    try {
        const { stdout, stderr } = await promisify(execFile)(
            process.execPath,
            ['--no-strip-types', '--import', '@snovader/node-hooks/register', BENK_D8, ...args],
            { cwd: REPOSITORY, env: { ...process.env, ...env } }
        );
        return { status: 0, stdout, stderr };
    } catch (error) {
        const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
        return { status: code, stdout, stderr };
    }
}

/** A temporary directory, for a test to write in, which it removes after */
async function inDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), 'benk-d8-'));
    try {
        return await use(directory);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/** The lines of a report, from its heading */
function reportOf(output: string): string[] {
    const lines = output.split(/\r?\n/);
    const heading = lines.findIndex(line => line.startsWith('V8 report of '));
    expect(heading, output).not.toBe(-1);

    return lines.slice(heading);
}

describe('benk-d8', () => {
    it('reads the script and its options before it runs d8, and says what is wrong', async () => {
        const missing = '--d8=/nowhere/d8';

        for (const [args, error] of [
            [
                [missing],
                'TypeError: Expected a script to run in d8, as benk-d8 bench.mjs -- --v8-report, got none'
            ],
            [
                [missing, D8_BUNDLE, '--rounds', '6'],
                'TypeError: Expected -- after the script, before its options, as d8 takes them, got --rounds'
            ],
            [[missing, D8_BUNDLE, '--', '--round', '6'], 'TypeError: Expected an option, one of'],
            [
                [missing, D8_BUNDLE, '--', '--rounds', '0'],
                'RangeError: Expected --rounds to be an integer of at least 1, got 0'
            ],
            [
                ['--d8', D8_BUNDLE],
                "TypeError: Expected the path of d8's binary in --d8=<path>, got --d8"
            ],
            [
                ['--d8=', D8_BUNDLE],
                "TypeError: Expected the path of d8's binary in --d8=<path>, got --d8="
            ],
            [
                [missing, D8_BUNDLE, '--', '--v8-check'],
                "Error: Expected no --v8-check in d8, nor in benk-d8: V8's check needs Node's traced run"
            ],
            [
                [missing, D8_BUNDLE, '--', '--v8-max-bytecode', '400'],
                'Error: Expected no --v8-max-bytecode in d8, nor in benk-d8'
            ],
            [
                [missing, D8_BUNDLE, '--', '--processes', '2', '--json', '/nowhere/results.json'],
                'Error: Expected the directory of --json to be writable, got '
            ],
            [
                [missing, D8_BUNDLE, '--', '--base', BUILD_BASE],
                'TypeError: Expected --base and --head to name the modules of the builds to compare'
            ],
            [
                [missing, D8_BUNDLE, '--', '--base', BUILD_BASE, '--head', BUILD_BASE],
                'TypeError: Expected --base and --head to name two builds, but both are '
            ]
        ] satisfies Array<[string[], string]>) {
            const { status, stdout, stderr } = await runCommand(args);

            expect(status, args.join(' ')).toBe(1);
            expect(stderr, args.join(' ')).toContain(`benk-d8: ${error}`);
            expect(stdout).toBe('');
        }
    });

    it('says how to get d8, when it has none to run', async () => {
        const { status, stderr } = await runCommand([
            '--d8=/nowhere/d8',
            D8_BUNDLE,
            '--',
            '--v8-report'
        ]);

        expect(status).toBe(1);
        expect(stderr.trimEnd()).toBe(
            "benk-d8: Error: Expected to run d8, V8's shell, as /nowhere/d8, got ENOENT: install it, as with brew install v8, or give the path of its binary with --d8=<path>"
        );
    });
});

/**
 * Runs benk-d8 with `fake-d8.ts` as d8, in a mode of its own, and returns
 * what it wrote, and the arguments of each run of d8
 */
async function runFake(mode: string, args: string[]): Promise<CommandRun & { d8Runs: string[][] }> {
    return inDirectory(async directory => {
        const d8 = join(directory, 'd8');
        const recorded = join(directory, 'args.jsonl');
        const fake = join(import.meta.dirname, 'fake-d8.ts');
        await writeFile(
            d8,
            `#!/bin/sh\nexec '${process.execPath}' --no-strip-types --import @snovader/node-hooks/register '${fake}' "$@"\n`
        );
        await chmod(d8, 0o755);

        const run = await runCommand([`--d8=${d8}`, ...args], {
            FAKE_D8: mode,
            FAKE_D8_ARGS: recorded
        });
        const lines = (await readFile(recorded, 'utf8')).trimEnd().split('\n');
        return { ...run, d8Runs: lines.map(line => JSON.parse(line) as string[]) };
    });
}

/**
 * What benk-d8 told a run of `--processes` that it is, in the first script
 * that it gave d8 before the benchmark
 */
function processRunOf(args: string[]): { file: string; first: boolean } {
    const assigned = "globalThis[Symbol.for('benk.d8.processRun')] = ";
    expect(args[0]).toBe('-e');
    expect(args[1].startsWith(assigned), args[1]).toBe(true);

    return JSON.parse(args[1].slice(assigned.length)) as { file: string; first: boolean };
}

/** A value of each option of the script's that takes one, which it accepts */
const VALUES: Record<string, string[]> = {
    rounds: ['6', '31'],
    'warmup-rounds': ['0', '2'],
    'sample-ms': ['0.5', '2'],
    filter: ['^sums$', 'a=b'],
    json: ['-', 'results.json'],
    'v8-filter': ['^sum$', '-x']
};

/** One of the script's options, in each form that it takes */
const scriptOption = fc.oneof(
    fc
        .tuple(fc.boolean(), fc.constantFrom('aa', 'heap', 'v8-report'))
        .map(([negated, flag]) => [`--${negated ? 'no-' : ''}${flag}`]),
    fc
        .constantFrom(...Object.keys(VALUES))
        .chain(name => fc.tuple(fc.constant(name), fc.constantFrom(...VALUES[name]), fc.boolean()))
        .map(([name, text, inline]) =>
            inline || text.startsWith('-') ? [`--${name}=${text}`] : [`--${name}`, text]
        )
);

describe.skipIf(process.platform === 'win32')('benk-d8 with d8 faked', () => {
    it.prop([fc.array(scriptOption, { maxLength: 6 }).map(options => options.flat())], {
        numRuns: 10
    })(
        "passes d8 the script's options after --, and the traced run those that change what's measured",
        async options => {
            const flags = ['--max-inlined-bytecode-size=100', '--harmony-temporal'];
            const parsed = parseOptions(options);
            const report = { v8Report: false, v8Filter: undefined };

            const { status, stderr, d8Runs } = await runFake('replay', [
                ...flags,
                D8_BUNDLE,
                '--',
                ...options
            ]);
            const [first, traced] = d8Runs.map(args => ({
                flags: args.slice(0, args.indexOf(D8_BUNDLE)),
                options: parseOptions(args.slice(args.indexOf(D8_BUNDLE) + 2))
            }));

            expect(status, stderr).toBe(0);
            expect(d8Runs).toHaveLength(parsed.v8Report ? 2 : 1);
            expect(first).toStrictEqual({ flags, options: { ...parsed, ...report } });
            if (traced != null) {
                // d8 evaluates the marker before applying the script's flags.
                expect(traced.flags.slice(2, -1)).toStrictEqual([...flags, ...TRACE_FLAGS]);
                expect(traced.flags.at(-1)).toMatch(/^--logfile=.+code\.log$/);
                expect(traced.options).toStrictEqual({ ...parsed, ...report, json: undefined });
            }
        }
    );

    it("prints V8's report of the traced run after d8's output, and names d8's version", async () => {
        const { status, stdout } = await runFake('replay', [
            D8_BUNDLE,
            '--',
            '--v8-filter',
            '^sum$'
        ]);

        expect(status).toBe(0);
        expect(stdout.split('\n')[0]).toBe('d8 ran the script');
        expect(reportOf(stdout)).toStrictEqual([
            `V8 report of ${D8_BUNDLE}, from a run of it in d8 ${D8_VERSION} with V8's traces, whose times aren't reported.`,
            "Per function of the script, and per function that deoptimized in the script's code: the tiers that V8 compiled it to, what Turbofan inlined into it and where it inlined it, with sizes of bytecode, and its deoptimizations.",
            'Only the functions whose names match ^sum$.',
            `sum ${BENCH}:19:13, 37 B of bytecode`,
            '  compiled to Maglev ×3, Turbofan ×3',
            `  inlined into run ${BENCH}:98:22 ×2`,
            `  deoptimized in Turbofan's code: wrong map (eager), at ${BENCH}:21:32 ×2`,
            ''
        ]);
    });

    it('prints the report to stderr for --json -, as the tables go there', async () => {
        const { status, stdout, stderr } = await runFake('replay', [
            D8_BUNDLE,
            '--',
            '--json',
            '-',
            '--v8-report'
        ]);

        expect(status).toBe(0);
        expect(stdout).toBe('d8 ran the script\n');
        expect(reportOf(stderr)[0]).toMatch(/^V8 report of /);
    });

    it("exits with d8's code, and traces nothing, when the script fails in d8", async () => {
        const { status, stdout, stderr, d8Runs } = await runFake('fails', [
            D8_BUNDLE,
            '--',
            '--v8-report'
        ]);

        expect(status).toBe(1);
        expect(stdout).toContain('Error: boom');
        expect(stdout).not.toContain('V8 report');
        expect(stderr).toBe('');
        expect(d8Runs).toHaveLength(1);
    });

    it('throws for a traced run that fails, with the end of its output', async () => {
        const { status, stdout, stderr } = await runFake('fails-traced', [
            D8_BUNDLE,
            '--',
            '--v8-report'
        ]);

        expect(status).toBe(1);
        expect(stdout).not.toContain('V8 report');
        expect(stderr).toMatch(
            new RegExp(
                `^benk-d8: Error: Expected the traced run of ${D8_BUNDLE} in d8 to exit with 0, got 1\\.`
            )
        );
        expect(stderr).toContain('\nError: boom\n    at /project/bench.mjs:2:7\n');
    });

    it("throws for a d8 that doesn't know a trace flag, rather than report without it", async () => {
        const { status, stdout, stderr } = await runFake('unknown-flag', [
            D8_BUNDLE,
            '--',
            '--v8-report'
        ]);

        expect(status).toBe(1);
        expect(stdout).not.toContain('V8 report');
        expect(stderr.trimEnd()).toBe(
            "benk-d8: Error: Expected d8 to know each of V8's flags of the traced run, got a warning that it doesn't know --trace-turbo-inlining: an older d8, or one built without them, may not have them"
        );
    });

    it('throws for a traced run without a code log, or without traces that it reads', async () => {
        const noLog = await runFake('no-log', [D8_BUNDLE, '--', '--v8-report']);
        const otherFormats = await runFake('other-formats', [D8_BUNDLE, '--', '--v8-report']);

        expect([noLog.status, otherFormats.status]).toStrictEqual([1, 1]);
        expect(noLog.stderr.trimEnd()).toBe(
            "benk-d8: Error: Expected d8 to write V8's code log in the traced run, got none"
        );
        expect(otherFormats.stderr.trimEnd()).toBe(
            `benk-d8: Error: Expected V8's compilations and functions in the traced run of ${D8_BUNDLE}, got 0 and 0: d8 15.8.62.9 may write other formats`
        );
    });

    it("runs d8 in each process, and prints the ratios across them after the first run's output", async () => {
        await inDirectory(async directory => {
            const path = join(directory, 'results.json');
            const { status, stdout, stderr, d8Runs } = await runFake('measures', [
                D8_BUNDLE,
                '--',
                '--rounds',
                '6',
                '--processes',
                '3',
                '--json',
                path
            ]);
            const result = JSON.parse(await readFile(path, 'utf8')) as RunResult;
            const options = d8Runs.map(args =>
                parseOptions(args.slice(args.indexOf(D8_BUNDLE) + 2))
            );
            const lines = stdout.split('\n');
            const row = lines.find(line => line.startsWith('  other '));

            expect(status, stderr).toBe(0);
            // Each run gets the script's options, but --processes and --json
            expect(
                options.map(({ rounds, processes, json }) => [rounds, processes, json])
            ).toStrictEqual([
                [6, 1, undefined],
                [6, 1, undefined],
                [6, 1, undefined]
            ]);
            // Each run is told what it is before the script, which benk/d8's bench()
            // reads: a file of its own to record in, and whether it's the first
            const marks = d8Runs.map(processRunOf);
            expect(marks.map(mark => mark.first)).toStrictEqual([true, false, false]);
            expect(new Set(marks.map(mark => mark.file)).size).toBe(3);
            expect(d8Runs.map(args => args.slice(2, args.indexOf(D8_BUNDLE)))).toStrictEqual([
                [],
                ['-e', "globalThis[Symbol.for('benk.d8.firstBuild')] = 'head'"],
                []
            ]);
            // Only the first run's output shows
            expect(lines.filter(line => line.startsWith('d8 measured'))).toStrictEqual([
                'd8 measured other in 100 ns'
            ]);
            expect(lines).toContain('pair: 3 processes, by the fastest round');
            expect(row?.trim().split(/\s+/)).toStrictEqual([
                'other',
                '2.00×',
                '2.20×',
                '2.40×',
                '2.20×',
                '2.00–2.40'
            ]);
            expect(result.processes?.runs.map(run => run.runtime)).toStrictEqual([
                result.runtime,
                result.runtime
            ]);
            expect(result.processes?.groups[0].variants[1].median).toBeCloseTo(2.2);
        });
    });

    it("gives d8 the paths of the builds, and loads each build first in turn, and prints head's ratio to base across processes", async () => {
        await inDirectory(async directory => {
            const path = join(directory, 'results.json');
            const { status, stdout, stderr, d8Runs } = await runFake('compares', [
                D8_BUNDLE,
                '--',
                '--rounds',
                '6',
                '--warmup-rounds',
                '1',
                '--sample-ms',
                '0.01',
                '--base',
                BUILD_BASE,
                '--head',
                BUILD_HEAD,
                '--processes',
                '4',
                '--json',
                path
            ]);
            const result = JSON.parse(await readFile(path, 'utf8')) as RunResult;
            const builds = expectPresent(result.builds);
            const paths = [
                { module: BUILD_BASE, url: await realpath(join(REPOSITORY, BUILD_BASE)) },
                { module: BUILD_HEAD, url: await realpath(join(REPOSITORY, BUILD_HEAD)) }
            ];
            const given = [
                '-e',
                `globalThis[Symbol.for('benk.d8.builds')] = ${JSON.stringify(paths)}`
            ];
            const head = ['-e', "globalThis[Symbol.for('benk.d8.firstBuild')] = 'head'"];

            expect(status, stderr).toBe(0);
            expect(d8Runs.map(args => processRunOf(args).first)).toStrictEqual([
                true,
                false,
                false,
                false
            ]);
            expect(d8Runs.map(args => args.slice(2, args.indexOf(D8_BUNDLE)))).toStrictEqual([
                given,
                [...head, ...given],
                given,
                [...head, ...given]
            ]);
            // The script's options name the builds as the command line did
            expect(builds.base).toStrictEqual(paths[0]);
            expect(builds.loadedFirst).toStrictEqual(['base', 'head', 'base', 'head']);
            for (const ratio of builds.variants[0].ratios) {
                expectClose(expectPresent(ratio), 0.5);
            }
            // The comparison across the runs takes the place of each pair's ratios
            const lines = stdout.split('\n');
            expect(lines).toContain('calls: 4 processes, by the fastest round');
            expect(lines.some(line => line.startsWith('calls / sum: 4 processes'))).toBe(false);
            expect(lines).toContain(
                "  sort: within the A/A copy's noise: of 4 processes, its ratio equalled the A/A copy's in each, and its interval showed a difference in none"
            );
        });
    });

    it('writes the results with the other processes to stdout for --json -, and the rest to stderr', async () => {
        const { status, stdout, stderr } = await runFake('measures', [
            D8_BUNDLE,
            '--',
            '--processes',
            '2',
            '--json',
            '-'
        ]);
        const result = JSON.parse(stdout) as RunResult;

        expect(status, stderr).toBe(0);
        expect(result.processes?.runs).toHaveLength(1);
        expect(stderr).toContain('d8 measured other in 100 ns\n');
        expect(stderr).toContain('\npair: 2 processes, by the fastest round\n');
    });

    it("prints the ratios across processes of each call of bench(), and writes each call's results", async () => {
        await inDirectory(async directory => {
            const path = join(directory, 'results.json');
            const toFile = await runFake('measures-twice', [
                D8_BUNDLE,
                '--',
                '--processes',
                '3',
                '--json',
                path
            ]);
            const toStdout = await runFake('measures-twice', [
                D8_BUNDLE,
                '--',
                '--processes',
                '3',
                '--json',
                '-'
            ]);
            const written = JSON.parse(await readFile(path, 'utf8')) as RunResult;
            const lines = toFile.stdout.split('\n');

            expect(toFile.status, toFile.stderr).toBe(0);
            expect(toFile.d8Runs).toHaveLength(3);
            // In the order of the calls, after the first run's output
            expect(lines.filter(line => line.includes(': 3 processes, '))).toStrictEqual([
                'pair: 3 processes, by the fastest round',
                'second pair: 3 processes, by the fastest round'
            ]);
            expect(lines.indexOf('d8 measured other in 100 ns')).toBeLessThan(
                lines.indexOf('pair: 3 processes, by the fastest round')
            );
            // A file has the last call's results, as each call writes it again
            expect(written.groups.map(group => group.name)).toStrictEqual(['second pair']);
            expect(written.processes?.runs).toHaveLength(2);
            expect(written.processes?.groups[0].variants[1].median).toBeCloseTo(2.2);
            // And stdout each call's, one after another
            expect(toStdout.status, toStdout.stderr).toBe(0);
            const documents = toStdout.stdout
                .split(/^(?=\{$)/m)
                .map(text => JSON.parse(text) as RunResult);
            expect(documents.map(({ groups }) => groups[0].name)).toStrictEqual([
                'pair',
                'second pair'
            ]);
            expect(documents.map(({ processes }) => processes?.runs.length)).toStrictEqual([2, 2]);
        });
    });

    it('throws if a later run calls bench() fewer times than the first, or a run records nothing', async () => {
        const fewer = await runFake('measures-fewer', [D8_BUNDLE, '--', '--processes', '2']);
        const none = await runFake('replay', [D8_BUNDLE, '--', '--processes', '2']);

        expect(fewer.status).toBe(1);
        expect(fewer.stderr.trimEnd()).toBe(
            `benk-d8: Error: Expected run 2 of 2 of ${D8_BUNDLE} in d8 to call bench() 2 times or more, as the first run has, got 1`
        );
        expect(none.status).toBe(1);
        expect(none.d8Runs).toHaveLength(1);
        expect(none.stderr.trimEnd()).toBe(
            `benk-d8: Error: Expected run 1 of 2 of ${D8_BUNDLE} in d8 to record results of schema 8, got none: rebuild the script with the same version of benk as benk-d8, whose bench() records each of its calls`
        );
    });

    it('reports on V8 after the ratios across processes, from a traced run without --processes', async () => {
        const { status, stdout, stderr, d8Runs } = await runFake('measures', [
            D8_BUNDLE,
            '--',
            '--processes',
            '2',
            '--v8-report'
        ]);
        const traced = d8Runs.at(-1) ?? [];
        const ratios = stdout.indexOf('\npair: 2 processes, by the fastest round\n');

        expect(status, stderr).toBe(0);
        expect(d8Runs).toHaveLength(3);
        expect(traced).toContain('--log-code');
        expect(parseOptions(traced.slice(traced.indexOf(D8_BUNDLE) + 2))).toMatchObject({
            processes: 1,
            json: undefined
        });
        expect(ratios).toBeGreaterThan(-1);
        expect(ratios).toBeLessThan(stdout.indexOf('V8 report of '));
    });

    it("exits with d8's code if the first run fails, and throws if a later one does", async () => {
        const first = await runFake('fails', [D8_BUNDLE, '--', '--processes', '3']);
        const later = await runFake('measures-then-fails', [D8_BUNDLE, '--', '--processes', '3']);

        expect(first.status).toBe(1);
        expect(first.d8Runs).toHaveLength(1);
        expect(first.stdout).toContain('Error: boom');
        expect(later.status).toBe(1);
        expect(later.d8Runs).toHaveLength(2);
        // A later run's stdout doesn't show where the tables go
        expect(later.stdout).not.toContain('printed');
        expect(later.stdout).not.toContain('Error: boom');
    });

    it("prints the end of a later run's stdout to stderr if the run fails, from a line's start", async () => {
        const { status, stderr } = await runFake('measures-then-fails', [
            D8_BUNDLE,
            '--',
            '--processes',
            '3'
        ]);
        const lines = stderr.trimEnd().split('\n');
        const printed = lines.filter(line => line.startsWith('printed '));

        expect(status).toBe(1);
        // fake-d8.ts printed 4000 lines, more than benk-d8 keeps
        expect(printed.length).toBeGreaterThan(0);
        expect(printed.length).toBeLessThan(4000);
        // Whole lines, up to the last
        expect(printed).toStrictEqual(
            printed.map((_, at) => `printed ${String(4001 - printed.length + at).padStart(4, '0')}`)
        );
        expect(lines.slice(printed.length)).toStrictEqual([
            '/project/bench.mjs:2: Error: boom',
            'Error: boom',
            '    at /project/bench.mjs:2:7',
            `benk-d8: Error: Expected run 2 of 3 of ${D8_BUNDLE} in d8 to exit with 0, got 1`
        ]);
    });
});

/** d8's version, or undefined where d8 isn't installed */
function d8Version(): string | undefined {
    const shell = spawnSync('d8', ['-e', 'print(version())'], { encoding: 'utf8' });

    return shell.error ? undefined : shell.stdout.trim();
}

const version = d8Version();

/** The flags of d8 that `D8Runtime`'s count of array buffers needs */
const BUFFER_FLAGS = ['--allow-natives-syntax', '--expose-gc', '--expose-statistics'];

/** A script that fills a `Float64Array` of 1,000 numbers in each call */
const BUFFERS_SCRIPT = `import { bench } from '@snovader/benk/d8';

function fillNumbers() {
    return new Float64Array(1000).fill(1);
}

await bench([{ name: 'buffers', variants: [{ name: 'fill', run: fillNumbers }] }]);
`;

const COMPARE_SCRIPT = `import { compareBuilds } from '@snovader/benk/d8';

const values = new Float64Array(1000).fill(1);

await compareBuilds(build => [
    { name: 'sum', variants: [{ name: 'numbers', run: () => build.sum(values) }] }
]);
`;

/** A build of the code that `COMPARE_SCRIPT` compares */
const SUM_BUILD = `export function sum(values) {
    let total = 0;
    for (let i = 0; i < values.length; i++) {
        total += values[i];
    }
    return total;
}
`;

/**
 * Writes the script to the directory, bundled with `@snovader/benk/d8` as this
 * process resolves it, from its source or from its bundle, as d8 runs a
 * script of one module, and returns the bundle's path
 */
async function writeScript(directory: string, name: string, code: string): Promise<string> {
    const source = join(directory, `${name}-source.mjs`);
    const script = join(directory, `${name}.mjs`);
    await writeFile(source, code);

    await build({
        input: source,
        output: { file: script },
        platform: 'neutral',
        resolve: {
            alias: { '@snovader/benk/d8': fileURLToPath(import.meta.resolve('@snovader/benk/d8')) }
        },
        // The bundle in dist/, which tsconfig.json doesn't include
        tsconfig: false,
        logLevel: 'silent'
    });

    return script;
}

describe.runIf(version)('benk-d8 in d8', () => {
    const QUICK = ['--rounds', '6', '--warmup-rounds', '1'];

    it("runs the script in d8, and then reports V8's work in its sources", async () => {
        const { status, stdout, stderr } = await runCommand([
            D8_BUNDLE,
            '--',
            ...QUICK,
            '--v8-filter',
            '^sum$'
        ]);
        const report = reportOf(stdout);

        expect(status, stderr).toBe(0);
        expect(stdout.split('\n')[0]).toMatch(new RegExp(`^d8 ${version}, `));
        expect(stdout).toContain('\nsums: ');
        expect(report.slice(0, 3)).toStrictEqual([
            `V8 report of ${D8_BUNDLE}, from a run of it in d8 ${version} with V8's traces, whose times aren't reported.`,
            "Per function of the script, and per function that deoptimized in the script's code: the tiers that V8 compiled it to, what Turbofan inlined into it and where it inlined it, with sizes of bytecode, and its deoptimizations.",
            'Only the functions whose names match ^sum$.'
        ]);
        expect(report[3]).toMatch(new RegExp(`^sum ${BENCH}:19:13, \\d+ B of bytecode$`));
    });

    it('writes the results of the first run as JSON to stdout, and the tables and report to stderr', async () => {
        const { status, stdout, stderr } = await runCommand([
            D8_BUNDLE,
            '--',
            ...QUICK,
            '--json',
            '-',
            '--v8-report'
        ]);
        const result = JSON.parse(stdout) as { runtime: { name: string } };

        expect(status, stderr).toBe(0);
        expect(result.runtime.name).toBe('d8');
        expect(stderr).toContain('\nsums: ');
        expect(reportOf(stderr)[0]).toMatch(/^V8 report of /);
    });

    it('accepts --processes 1 with a bundle made before the option existed', async () => {
        const { status, stdout, stderr } = await runCommand([
            D8_BUNDLE,
            '--',
            ...QUICK,
            '--processes=1',
            '--json',
            '-'
        ]);

        expect(status, stderr).toBe(0);
        expect((JSON.parse(stdout) as { schema: number }).schema).toBe(3);
    });

    it('asks for a rebuilt bundle before aggregating a different result schema', async () => {
        const { status, stdout, stderr } = await runCommand([
            D8_BUNDLE,
            '--',
            ...QUICK,
            '--processes',
            '2',
            '--json',
            '-'
        ]);

        expect(status).toBe(1);
        // The fixture's bundle has a bench() that records no calls for benk-d8
        expect(stderr).toContain('record results of schema 8, got none: rebuild the script');
        expect(stdout).toBe('');
    });

    it('summarizes the current d8 bundle with a trailing option terminator', async () => {
        await inDirectory(async directory => {
            const script = await writeScript(directory, 'buffers', BUFFERS_SCRIPT);
            const { status, stdout, stderr } = await runCommand([
                script,
                '--',
                ...QUICK,
                '--processes',
                '2',
                '--json',
                '-',
                '--'
            ]);

            expect(status, stderr).toBe(0);
            const result = JSON.parse(stdout) as RunResult;
            expect(result.schema).toBe(8);
            expect(result.v8Report).toBeNull();
            expect(result.runtime.name).toBe('d8');
            expect(result.processes?.runs).toHaveLength(1);
            expect(result.processes?.groups.map(group => group.name)).toStrictEqual(['buffers']);
            expect(stderr).toMatch(/\nbuffers: 2 processes, by the (fastest|median) round\n/);
        });
    });

    it('compares two builds in d8, at paths from its working directory, and loads each first in turn', async () => {
        await inDirectory(async directory => {
            const script = await writeScript(directory, 'compare', COMPARE_SCRIPT);
            await writeFile(join(directory, 'base.mjs'), SUM_BUILD);
            await writeFile(join(directory, 'head.mjs'), SUM_BUILD);
            const head = relative(REPOSITORY, join(directory, 'head.mjs'));
            const { status, stdout, stderr } = await runCommand([
                script,
                '--',
                ...QUICK,
                '--base',
                join(directory, 'base.mjs'),
                '--head',
                head,
                '--processes',
                '2',
                '--json',
                '-'
            ]);

            expect(status, stderr).toBe(0);
            const result = JSON.parse(stdout) as RunResult;
            const builds = expectPresent(result.builds);
            expect(result.runtime.name).toBe('d8');
            expect(builds.head).toStrictEqual({
                module: head,
                url: await realpath(join(directory, 'head.mjs'))
            });
            expect(builds.loadedFirst).toStrictEqual(['base', 'head']);
            expect(result.groups.map(group => group.name)).toStrictEqual(['sum / numbers']);
            expect(stderr).toMatch(/\nsum: 2 processes, by the (fastest|median) round\n/);
        });
    });

    it('loads the paths chosen by each call and records the order observed in real d8 processes', async () => {
        await inDirectory(async directory => {
            const base = join(directory, 'base.mjs');
            const head = join(directory, 'head.mjs');
            await writeFile(base, "export const name = 'base';");
            await writeFile(head, "export const name = 'head';");
            // A script can choose absolute paths itself or swap the wrapper's relative arguments.
            for (const wrapperPaths of [false, true]) {
                const modules = wrapperPaths
                    ? [relative(REPOSITORY, head), relative(REPOSITORY, base)]
                    : [base, head];
                const script = await writeScript(
                    directory,
                    'orders',
                    `
                    import { compareBuilds } from '@snovader/benk/d8';
                    const made = [];
                    const orderFile = ${JSON.stringify(join(directory, 'order'))};
                    await compareBuilds(build => {
                        made.push(build.name);
                        return [{ name: 'calls', variants: [{ name: 'name', run: () => build.name }] }];
                    }, { args: [...globalThis.arguments, '--base', ${JSON.stringify(modules[0])},
                             '--head', ${JSON.stringify(modules[1])}] });
                    writeFile(orderFile, read(orderFile) + made.join(' ') + '\\n');
                `
                );
                await writeFile(join(directory, 'order'), '');
                const args = wrapperPaths ? ['--base', modules[1], '--head', modules[0]] : [];
                const run = await runCommand([
                    script,
                    '--',
                    ...QUICK,
                    ...args,
                    '--processes',
                    '2',
                    '--json',
                    '-'
                ]);
                expect(run.status, run.stdout + run.stderr).toBe(0);
                const result = JSON.parse(run.stdout) as RunResult;
                const builds = expectPresent(result.builds);
                expect(builds.base).toStrictEqual({
                    module: modules[0],
                    url: wrapperPaths ? await realpath(head) : base
                });
                expect(builds.loadedFirst).toStrictEqual(['base', 'head']);
                expect(await readFile(join(directory, 'order'), 'utf8')).toBe(
                    wrapperPaths ? 'head base\nbase head\n' : 'base head\nhead base\n'
                );
            }
        });
    });

    it('counts array buffers with the flags of d8 that the count needs, and reports with them', async () => {
        await inDirectory(async directory => {
            const script = await writeScript(directory, 'buffers', BUFFERS_SCRIPT);

            const { status, stdout, stderr } = await runCommand([
                ...BUFFER_FLAGS,
                script,
                '--',
                ...QUICK,
                '--json',
                '-',
                '--v8-filter',
                '^fillNumbers$'
            ]);
            const result = JSON.parse(stdout) as RunResult;
            const report = reportOf(stderr);

            expect(status, stderr).toBe(0);
            expect(result.runtime.flags).toStrictEqual([...BUFFER_FLAGS, 'unknown']);
            expect(
                result.groups[0].variants.map(({ arrayBufferBytes }) => arrayBufferBytes)
            ).toStrictEqual([8000, 8000]);
            expect(report[2]).toBe('Only the functions whose names match ^fillNumbers$.');
            expect(report[3]).toMatch(/^fillNumbers \S+buffers\.mjs:\d+:\d+, \d+ B of bytecode$/);
        });
    });

    it('calls after only in the first run of --v8-report', async () => {
        await inDirectory(async directory => {
            const count = join(directory, 'calls');
            await writeFile(count, '0');
            const script = await writeScript(
                directory,
                'after',
                `
                import { bench } from '@snovader/benk/d8';
                const count = ${JSON.stringify(count)};
                await bench([{ name: 'calls', variants: [{ name: 'one', run: () => 1 }] }], {
                    after() { writeFile(count, String(Number(read(count)) + 1)); }
                });
            `
            );

            const { status, stdout, stderr } = await runCommand([
                '--module',
                script,
                '--',
                ...QUICK,
                '--v8-report'
            ]);

            expect(status, stderr).toBe(0);
            expect(reportOf(stdout)[0]).toContain('V8 report of');
            expect(await readFile(count, 'utf8')).toBe('1');
        });
    });

    it('calls after only in the first run of --processes, whose output shows', async () => {
        await inDirectory(async directory => {
            const count = join(directory, 'calls');
            await writeFile(count, '0');
            const script = await writeScript(
                directory,
                'after',
                `
                import { bench } from '@snovader/benk/d8';
                const count = ${JSON.stringify(count)};
                await bench([{ name: 'calls', variants: [{ name: 'one', run: () => 1 }] }], {
                    after(print, { processes }) {
                        writeFile(count, String(Number(read(count)) + 1));
                        print(\`after: \${processes === null ? 'no' : 'with'} processes\`);
                    }
                });
            `
            );

            const { status, stdout, stderr } = await runCommand([
                '--module',
                script,
                '--',
                ...QUICK,
                '--processes',
                '3'
            ]);
            const lines = stdout.split('\n');

            expect(status, stderr).toBe(0);
            expect(await readFile(count, 'utf8')).toBe('1');
            // d8's first run calls it, before benk-d8 prints the ratios across processes
            expect(lines.filter(line => line.startsWith('after: '))).toStrictEqual([
                'after: no processes'
            ]);
            expect(lines.indexOf('after: no processes')).toBeLessThan(
                lines.indexOf('calls: 3 processes, by the fastest round')
            );
        });
    });

    it('prints the ratios across processes of each call of bench() in a script, and writes each', async () => {
        await inDirectory(async directory => {
            const script = await writeScript(
                directory,
                'twice',
                `
                import { bench } from '@snovader/benk/d8';
                await bench([{ name: 'first', variants: [{ name: 'one', run: () => 1 }] }]);
                await bench([{ name: 'second', variants: [{ name: 'two', run: () => 2 }] }]);
            `
            );

            const { status, stdout, stderr } = await runCommand([
                '--module',
                script,
                '--',
                ...QUICK,
                '--processes',
                '2',
                '--json',
                '-'
            ]);
            const results = stdout.split(/^(?=\{$)/m).map(text => JSON.parse(text) as RunResult);
            const lines = stderr.split('\n');

            expect(status, stderr).toBe(0);
            expect(results.map(({ groups }) => groups[0].name)).toStrictEqual(['first', 'second']);
            expect(results.map(({ processes }) => processes?.runs.length)).toStrictEqual([1, 1]);
            expect(
                results.map(({ processes }) => processes?.groups[0].variants[0].name)
            ).toStrictEqual(['one', 'two']);
            // Each call's table across processes, after the first run's tables
            expect(lines.filter(line => line.includes(': 2 processes, '))).toHaveLength(2);
            expect(lines.findLastIndex(line => line.startsWith('second'))).toBeGreaterThan(
                lines.findIndex(line => line.startsWith('first: 2 processes, '))
            );
        });
    });

    it("exits with d8's code, and traces nothing, when the script throws in d8", async () => {
        await inDirectory(async directory => {
            const script = join(directory, 'throws.mjs');
            await writeFile(script, "throw new Error('Thrown in d8');\n");

            const { status, stdout } = await runCommand([script, '--', '--v8-report']);

            expect(status).toBe(1);
            expect(stdout).toContain('Error: Thrown in d8');
            expect(stdout).not.toContain('V8 report');
        });
    });
});
