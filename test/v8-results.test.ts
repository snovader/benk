// V8's report as the results have it: the traced run's markers, what the
// traces tie to each variant, Turbofan's limits, and the check of
// `--v8-check`, on the fixtures' traced runs of `fixtures/v8/bench.ts`
import { describe, expect } from 'hypotes';
import { fc, it } from 'hypotes/fast-check';
import {
    measureGroups,
    type GroupResult,
    type V8Check,
    type V8VariantDeoptimization,
    type VariantV8
} from '@snovader/benk';
import { functionPositions } from '#source/node/function-positions';
import {
    readTracedOutput,
    type MarkedOutput,
    type Marker,
    type TracedBench,
    type TracedGroup
} from '#source/node/traced-markers';
import { checkFunctions, timedGroups } from '#source/node/v8-check';
import { FunctionLog, type CollectedFunctions } from '#source/node/v8-functions';
import { parseInliningLimits, readInliningLimits } from '#source/node/v8-limits';
import { formatCheck, formatLimits, formatVariants, isScriptUrl } from '#source/node/v8-report';
import { variantsV8 } from '#source/node/v8-results';
import {
    parseTrace,
    type LoggedFunction,
    type SourcePosition,
    type TurbofanCompilation,
    type V8Trace
} from '#source/node/v8-trace';
import { expectPresent } from './expectations.ts';
import { FakeRuntime } from './fake-runtime.ts';
import {
    fixture,
    listedFunctions,
    traced,
    BENCH,
    BENCH_URL,
    BENK_SOURCE,
    REPOSITORY,
    VERSIONS
} from './v8-fixtures.ts';

const isScript = (url: string): boolean => isScriptUrl(url, BENK_SOURCE);

/** V8's defaults in Node 26, as `node --v8-options` printed them */
const LIMITS = {
    maxInlinedBytecodeSize: 460,
    maxInlinedBytecodeSizeCumulative: 920,
    maxInlinedBytecodeSizeSmall: 30
};

/** Where V8 placed the `run` of each variant of `bench.ts`, as the traced run read it */
const RUNS: Record<string, [line: number, column: number]> = {
    integers: [80, 9],
    mean: [84, 9],
    switching: [90, 9],
    mixed: [94, 9]
};

/** The results of a run of `bench.ts`'s group, with its names, from a fake runtime */
async function benchResults(): Promise<GroupResult[]> {
    const runtime = new FakeRuntime();
    const { groups } = await measureGroups(
        [{ name: 'sums', variants: Object.keys(RUNS).map(name => runtime.variant(name, 10)) }],
        { sampleTime: 0.01, warmupRounds: 0, rounds: 1, heap: false, runtime }
    );

    return groups;
}

const results = await benchResults();

/** Where the traced run placed the `run` of a variant of `bench.ts` */
function runOf(name: string): SourcePosition {
    const [line, column] = RUNS[name === 'integers A/A' ? 'integers' : name];

    return { url: BENCH_URL, line, column };
}

/**
 * The groups of the results as the traced run would mark them, by their
 * names, or by another, with each variant's run where `run` places it
 */
function tracedGroups({
    name,
    run = runOf
}: {
    name?: string;
    run?: (variant: string, i: number) => SourcePosition | null;
} = {}): TracedGroup[] {
    return results.map(group => ({
        name: name ?? group.name,
        variants: group.variants.map((variant, i) => ({
            name: variant.name,
            role: variant.role,
            run: run(variant.name, i)
        }))
    }));
}

/** What V8 did with each variant of `bench.ts`, by its name, in a version's traced run */
function variantsOf(
    version: string,
    groups: TracedGroup[] = tracedGroups()
): Map<string, VariantV8 | null> {
    const { trace, logged } = traced(version);
    const [variants] = variantsV8(
        results,
        { trace, timed: [], unplaced: null, groups },
        new FunctionLog(logged)
    );

    return new Map(results[0].variants.map(({ name }, i) => [name, variants[i]]));
}

describe('variantsV8', () => {
    // The loops of each variant that the traces tie to its run: by Turbofan's
    // compilations, in Node 24, and by Maglev's deoptimizations in each
    const LOOPS: Record<string, Record<string, number>> = {
        '24.22.3': { integers: 2, mean: 1, switching: 1, mixed: 0, 'integers A/A': 2 },
        '26.13.0': { integers: 2, mean: 1, switching: 0, mixed: 0, 'integers A/A': 2 },
        '27.0.0-alpha.0.0.0': { integers: 2, mean: 1, switching: 0, mixed: 1, 'integers A/A': 2 }
    };

    it.each(VERSIONS)('ties the timer loops to the variants of their runs on Node %s', version => {
        const variants = variantsOf(version);
        const loops = Object.fromEntries(
            Array.from(variants, ([name, v8]) => [name, expectPresent(v8).loops])
        );

        expect(loops).toStrictEqual(LOOPS[version]);
    });

    it.each(VERSIONS)("names each variant's run, and those that share it, on Node %s", version => {
        const variants = variantsOf(version);

        for (const [name, v8] of variants) {
            const [line, column] = RUNS[name === 'integers A/A' ? 'integers' : name];
            const { run } = expectPresent(v8);
            expect(run?.name).toBe('run');
            expect(run?.position).toStrictEqual({ url: BENCH_URL, line, column });
        }
        expect(variants.get('integers')?.sharedWith).toStrictEqual([
            { group: 'sums', variant: 'integers A/A' }
        ]);
        expect(variants.get('integers A/A')?.sharedWith).toStrictEqual([
            { group: 'sums', variant: 'integers' }
        ]);
        expect(variants.get('mean')?.sharedWith).toStrictEqual([]);
    });

    it('writes what Turbofan inlined into the loops of a variant, and their deoptimizations', () => {
        const mean = expectPresent(variantsOf('24.22.3').get('mean'));

        expect(mean.inlining.map(({ function: fn, inlined }) => [fn.name, inlined])).toStrictEqual([
            ['now', true],
            ['run', true],
            ['mean, μ', true],
            ['sum', true],
            ['wrappedFn', true],
            ['', true]
        ]);
        expect(
            mean.deoptimizations.map(({ code, reason, positions }) => [
                code,
                reason,
                positions.map(({ line, column }) => `${line}:${column}`).join(' ')
            ])
        ).toStrictEqual([
            ['loop', 'wrong map', '73:45 84:36 5:9'],
            ['run', 'wrong map', '17:29 73:24 84:36']
        ]);
    });

    it.prop([
        fc.array(fc.constantFrom(...Object.keys(RUNS), undefined), { minLength: 5, maxLength: 5 })
    ])('gives the variants with the same run the same loops, and each the others', assigned => {
        // The runs of the five variants, each one of bench.ts's, or none
        const groups = tracedGroups({
            run: (_, i) => {
                const run = assigned[i];
                return run == null ? null : runOf(run);
            }
        });
        const variants = Array.from(variantsOf('26.13.0', groups).values(), v8 =>
            expectPresent(v8)
        );

        for (const [i, v8] of variants.entries()) {
            const same = variants
                .map((other, j) => [other, j] as const)
                .filter(([, j]) => j !== i && assigned[i] != null && assigned[j] === assigned[i]);

            expect(v8.sharedWith.map(({ variant }) => variant)).toStrictEqual(
                same.map(([, j]) => results[0].variants[j].name)
            );
            for (const [other] of same) {
                expect(other.loops).toBe(v8.loops);
                expect(other.loopTiers).toStrictEqual(v8.loopTiers);
            }
            if (assigned[i] == null) {
                expect(v8.run).toBeNull();
                expect(v8.loops).toBe(0);
            }
        }
    });

    it('has nothing of a group that the traced run measured under another name', () => {
        const groups = tracedGroups({ name: 'other' });

        expect(Array.from(variantsOf('26.13.0', groups).values())).toStrictEqual([
            null,
            null,
            null,
            null,
            null
        ]);
    });

    it('writes the lines of each variant beside its name in the table', () => {
        const variants = variantsOf('26.13.0');
        const group: GroupResult = {
            ...results[0],
            variants: results[0].variants.map(variant =>
                Object.assign({}, variant, { v8: variants.get(variant.name) ?? null })
            )
        };

        const lines = formatVariants([group], { directory: REPOSITORY, isScript });
        const integers = lines.indexOf(
            `  integers: run ${BENCH}:80:9, 13 B of bytecode, compiled to Maglev ×2`
        );

        expect(lines[2]).toBe('sums');
        expect(lines.slice(integers, integers + 4)).toStrictEqual([
            `  integers: run ${BENCH}:80:9, 13 B of bytecode, compiled to Maglev ×2`,
            '    2 timer loops, also of integers A/A, compiled to Maglev ×4',
            `    loop deoptimized in Maglev's code: wrong map (eager), at ${BENCH}:17:29, inlined at ${BENCH}:80:15, inlined at <anonymous>:6:22 ×2`,
            `    run deoptimized in Maglev's code: wrong map (eager), at ${BENCH}:17:29, inlined at ${BENCH}:80:15`
        ]);
        expect(lines).toContain('    no timer loop that the traces tie to its run');
    });
});

describe('readTracedOutput', () => {
    const output = fixture('26.13.0', 'trace.txt');
    const lines = output.split('\n');
    // Where a marker can be: before a compilation or a deoptimization starts,
    // as V8 writes neither while JavaScript writes a marker
    const between = lines.flatMap((line, i) =>
        line.startsWith('[compiling method') || line.startsWith('[bailout (') ? [i] : []
    );
    const cuts = fc
        .uniqueArray(fc.constantFrom(...between), { minLength: 4, maxLength: 4 })
        .map(chosen => chosen.toSorted((a, b) => a - b));

    const marker = (json: object): string => `benk-traced-run ${JSON.stringify(json)}`;

    it.prop([cuts])(
        "places V8's lines between markers, without changing what they say",
        ([start, timed, done, end]) => {
            const marked = [
                ...lines.slice(0, start),
                marker({ bench: 0, event: 'start' }),
                ...lines.slice(start, timed),
                marker({ bench: 0, event: 'timed', group: 0 }),
                ...lines.slice(timed, done),
                marker({ bench: 0, event: 'done', group: 0 }),
                ...lines.slice(done, end),
                marker({ bench: 0, event: 'end' }),
                marker({ bench: 0, event: 'variants', groups: [] }),
                ...lines.slice(end)
            ].join('\n');

            const read = readTracedOutput(marked, true);
            const bench = expectPresent(read.benches.get(0));

            expect(read.trace).toStrictEqual(parseTrace(output));
            expect(bench.trace).toStrictEqual(parseTrace(lines.slice(start, end).join('\n')));
            expect(bench.timed).toStrictEqual([parseTrace(lines.slice(timed, done).join('\n'))]);
            expect(bench.groups).toStrictEqual([]);
        }
    );

    /** The output with the five markers of a `bench()` call, each at an offset of the output */
    const markedAt = (at: number[]): string => {
        const events = [
            marker({ bench: 0, event: 'start' }),
            marker({ bench: 0, event: 'timed', group: 0 }),
            marker({ bench: 0, event: 'done', group: 0 }),
            marker({ bench: 0, event: 'end' }),
            marker({ bench: 0, event: 'variants', groups: tracedGroups() })
        ];
        const marked = events.map((event, i) => `${output.slice(at[i - 1] ?? 0, at[i])}${event}\n`);

        return `${marked.join('')}${output.slice(at[4])}`;
    };
    const sorted = (offsets: number[]): number[] => offsets.toSorted((a, b) => a - b);

    // As Node writes V8's traces on Windows: in chunks of the C runtime's
    // buffer, among which a marker falls anywhere, often within a line
    const anywhere = fc
        .uniqueArray(fc.integer({ min: 1, max: output.length - 1 }), {
            minLength: 5,
            maxLength: 5
        })
        .map(sorted);

    it.prop([anywhere])(
        "cuts out markers wherever they fall, and doesn't place the traces by markers out of order",
        at => {
            const read = readTracedOutput(markedAt(at), false);
            const bench = expectPresent(read.benches.get(0));

            expect(read.trace).toStrictEqual(parseTrace(output));
            expect(bench.trace).toStrictEqual(read.trace);
            expect(bench.timed).toBeUndefined();
            expect(bench.groups).toStrictEqual(tracedGroups());
        }
    );

    // Within the first line of a compilation or a deoptimization, whose
    // start V8 wrote before the marker, as in one run in CI
    // The offset in the output of each line's start
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of lines) {
        lineStarts.push(offset);
        offset += line.length + 1;
    }
    const withinFirstLines = fc
        .uniqueArray(
            fc
                .constantFrom(...between)
                .chain(i =>
                    fc.integer({ min: lineStarts[i], max: lineStarts[i] + lines[i].length })
                ),
            { minLength: 5, maxLength: 5 }
        )
        .map(sorted);
    const lineStartOf = (offset: number): number => output.lastIndexOf('\n', offset - 1) + 1;

    it.prop([withinFirstLines])(
        'places a marker in order that falls within a line at the start of the line',
        at => {
            const read = readTracedOutput(markedAt(at), true);
            const bench = expectPresent(read.benches.get(0));
            const [start, timed, done, end] = at.map(lineStartOf);

            expect(read.trace).toStrictEqual(parseTrace(output));
            expect(bench.trace).toStrictEqual(parseTrace(output.slice(start, end)));
            expect(bench.timed).toStrictEqual([parseTrace(output.slice(timed, done))]);
            expect(bench.groups).toStrictEqual(tracedGroups());
        }
    );

    it.each([
        ['all of', 0, lines.length],
        ['none of', 0, 0]
    ])("counts a variant's deoptimizations in %s the timed rounds", (_, timed, done) => {
        const { logged } = traced('26.13.0');
        const marked = [
            marker({ bench: 0, event: 'start' }),
            ...lines.slice(0, timed),
            marker({ bench: 0, event: 'timed', group: 0 }),
            ...lines.slice(timed, done),
            marker({ bench: 0, event: 'done', group: 0 }),
            ...lines.slice(done),
            marker({ bench: 0, event: 'end' }),
            marker({ bench: 0, event: 'variants', groups: tracedGroups() })
        ].join('\n');
        const deoptimizationsOf = (inOrder: boolean): V8VariantDeoptimization[] => {
            const bench = expectPresent(readTracedOutput(marked, inOrder).benches.get(0));
            const [variants] = variantsV8(results, bench, new FunctionLog(logged));

            return variants.flatMap(v8 => expectPresent(v8).deoptimizations);
        };

        const deoptimizations = deoptimizationsOf(true);
        expect(deoptimizations.length).toBeGreaterThan(0);
        for (const { count, timed: inTimedRounds } of deoptimizations) {
            expect(inTimedRounds).toBe(done === 0 ? 0 : count);
        }
        // Where the markers aren't in order, as on Windows, the traces can't say
        expect(
            deoptimizationsOf(false).map(({ timed: inTimedRounds }) => inTimedRounds)
        ).toStrictEqual(deoptimizations.map(() => null));
    });

    it('reads a line that only starts as a marker as one of the script', () => {
        const read = readTracedOutput(`benk-traced-run {not JSON\n${output}`, true);

        expect(read.trace).toStrictEqual(parseTrace(output));
        expect(read.benches.size).toBe(0);
    });
});

describe('overlapping calls of bench()', () => {
    const output = fixture('26.13.0', 'trace.txt');
    const lines = output.split('\n');
    const read = (text: string, inOrder = true): MarkedOutput => readTracedOutput(text, inOrder);
    const log = new FunctionLog(traced('26.13.0').logged);
    const reports = listedFunctions(traced('26.13.0'));
    // Where a marker can be: before a compilation or a deoptimization starts
    const between = lines.flatMap((line, i) =>
        line.startsWith('[compiling method') || line.startsWith('[bailout (') ? [i] : []
    );
    // The one deoptimization of mix, a listed function, and the line after it
    const mix = lines.findIndex(
        line => line.startsWith('[bailout (') && line.includes('<JSFunction mix ')
    );
    const afterMix = expectPresent(between.find(i => i > mix));
    // The line before the output's last line break
    const END = lines.length - 1;

    /** Each call's groups, which only the first call's name as the results do */
    const groupsOf = (call: number): TracedGroup[] =>
        call === 0 ? tracedGroups() : tracedGroups({ name: `sums of call ${call}` });

    const start = (bench: number): Marker => ({ bench, event: 'start' });
    const timed = (bench: number, group = 0): Marker => ({ bench, event: 'timed', group });
    const done = (bench: number, group = 0): Marker => ({ bench, event: 'done', group });
    const end = (bench: number): Marker => ({ bench, event: 'end' });
    const variants = (bench: number, groups = groupsOf(bench)): Marker => ({
        bench,
        event: 'variants',
        groups
    });

    /** The fixture's trace with each marker before the line at its index, in order */
    const placedAt = (placed: Array<[at: number, marker: Marker]>): string => {
        const byLine = Map.groupBy(placed, ([at]) => at);
        const marked = lines.flatMap((line, i) => [
            ...(byLine.get(i) ?? []).map(
                ([, marker]) => `benk-traced-run ${JSON.stringify(marker)}`
            ),
            line
        ]);

        return marked.join('\n');
    };
    const traceOf = (from: number, to: number): V8Trace =>
        parseTrace(lines.slice(from, to).join('\n'));

    /** The check of a call, by its timed rounds, as `--v8-check` checks it */
    const checkOf = (bench: TracedBench, maxInlinedBytecodeSize = 460): V8Check =>
        checkFunctions(reports, timedGroups(results, bench), log, {
            limits: { ...LIMITS, maxInlinedBytecodeSize },
            maxBytecodeSize: undefined,
            isScript
        });

    /** What a call's markers can't place, as the calls overlapped */
    const expectOverlapped = (marked: MarkedOutput, call: number): void => {
        const bench = expectPresent(marked.benches.get(call), `Expected call ${call}`);

        expect(bench.trace, `the trace of call ${call}`).toStrictEqual(marked.trace);
        expect(bench.timed, `the timed rounds of call ${call}`).toBeUndefined();
        expect(bench.unplaced).toBe('overlapped');
        expect(bench.groups).toStrictEqual(groupsOf(call));
    };

    it.each([
        [
            'the earlier one ends first',
            [
                [0, start(0)],
                [0, start(1)],
                [mix, timed(0)],
                [afterMix, done(0)],
                [afterMix, end(0)],
                [END, end(1)]
            ]
        ],
        [
            'the later one ends first',
            [
                [0, start(0)],
                [0, start(1)],
                [mix, timed(0)],
                [afterMix, done(0)],
                [afterMix, end(1)],
                [END, end(0)]
            ]
        ],
        [
            'the later one ends before the earlier one times its rounds',
            [
                [0, start(0)],
                [0, start(1)],
                [between[2], end(1)],
                [mix, timed(0)],
                [afterMix, done(0)],
                [afterMix, end(0)]
            ]
        ]
    ] satisfies Array<[string, Array<[number, Marker]>]>)(
        "places neither call's traces where %s, with each event once",
        (_, placed) => {
            const marked = read(placedAt([...placed, [END, variants(0)], [END, variants(1)]]));

            expect(marked.trace).toStrictEqual(parseTrace(output));
            expectOverlapped(marked, 0);
            expectOverlapped(marked, 1);
            // mix deoptimized in the first call's timed rounds, which no call is checked for
            for (const call of [0, 1]) {
                const check = checkOf(expectPresent(marked.benches.get(call)));
                expect(check.deoptimizationsChecked).toBe(false);
                expect(check.failures.map(failure => failure.kind)).toStrictEqual(['over budget']);
            }
        }
    );

    it('checks an isolated call after a chain of overlaps by its own timed rounds, with repeated group indices', () => {
        // Calls 0 and 2 overlap only call 1. Call 2's variants come in call 3.
        const [s1, t0, d0, s1b, e0, t1, d1, s2, e1, e2, s3] = between.slice(1, 12);
        expect(s3).toBeLessThan(mix);
        // A compilation after mix's deoptimization, alone between two markers
        const compiling = expectPresent(
            between.find(i => i > afterMix && lines[i].startsWith('[compiling method'))
        );
        const afterCompiling = expectPresent(between.find(i => i > compiling));
        const marked = read(
            placedAt([
                [s1, start(0)],
                [t0, timed(0)],
                [d0, done(0)],
                [s1b, start(1)],
                [e0, end(0)],
                [e0, variants(0)],
                [t1, timed(1)],
                [d1, done(1)],
                [s2, start(2)],
                [s2, timed(2)],
                [e1, end(1)],
                [e1, variants(1)],
                [e1, done(2)],
                [e2, end(2)],
                [s3, start(3)],
                [s3, variants(2)],
                [mix, timed(3)],
                [afterMix, done(3)],
                [afterMix, end(3)],
                [afterMix, variants(3)],
                [compiling, start(4)],
                [compiling, timed(4)],
                [afterCompiling, done(4)],
                [afterCompiling, end(4)],
                [END, variants(4)]
            ])
        );

        expect(marked.trace).toStrictEqual(parseTrace(output));
        for (const call of [0, 1, 2]) {
            expectOverlapped(marked, call);
        }

        const third = expectPresent(marked.benches.get(3));
        expect(third.unplaced).toBeNull();
        expect(third.trace).toStrictEqual(traceOf(s3, afterMix));
        expect(third.timed).toStrictEqual([traceOf(mix, afterMix)]);
        expect(third.groups).toStrictEqual(groupsOf(3));
        const thirdCheck = checkOf(third);
        expect(thirdCheck.deoptimizationsChecked).toBe(true);
        expect(
            thirdCheck.failures.map(failure =>
                failure.kind === 'deoptimized'
                    ? [failure.kind, failure.group, failure.function.name, failure.count]
                    : [failure.kind]
            )
        ).toStrictEqual([['over budget'], ['deoptimized', 'sums', 'mix', 1]]);

        // Without a deoptimization in its timed rounds, it's checked, and passes
        const fourth = expectPresent(marked.benches.get(4));
        expect(fourth.unplaced).toBeNull();
        expect(fourth.timed).toStrictEqual([traceOf(compiling, afterCompiling)]);
        expect(fourth.timed?.[0].deoptimizations).toStrictEqual([]);
        expect(fourth.timed?.[0].compilations).toHaveLength(1);
        const fourthCheck = checkOf(fourth, 1000);
        expect(fourthCheck).toStrictEqual({
            passed: true,
            deoptimizationsChecked: true,
            maxBytecodeSize: null,
            failures: []
        });
        expect(formatCheck(fourthCheck, REPOSITORY, fourth.unplaced)).toStrictEqual([
            '',
            "V8 check passed: no hot function of the report is over Turbofan's limit, and none deoptimized in the timed rounds."
        ]);
    });

    /** The markers of calls with each number of groups, in an order that the picks interleave */
    const interleaved = (groupCounts: number[], picks: Iterator<number>): Marker[] => {
        const queues = groupCounts.map((count, bench) => [
            start(bench),
            ...Array.from({ length: count }, (__, group) => [
                timed(bench, group),
                done(bench, group)
            ]).flat(),
            end(bench),
            variants(bench, [])
        ]);
        const markers: Marker[] = [];
        for (let left = queues.filter(queue => queue.length > 0); left.length > 0;) {
            const queue = left[expectPresent(picks.next().value) % left.length];
            markers.push(expectPresent(queue.shift()));
            left = queues.filter(queue => queue.length > 0);
        }

        return markers;
    };
    const schedules = fc
        .tuple(
            fc.array(fc.integer({ min: 1, max: 2 }), { minLength: 1, maxLength: 4 }),
            fc.iterator(fc.nat(), { minLength: Number.POSITIVE_INFINITY })
        )
        .map(([groupCounts, picks]) => interleaved(groupCounts, picks))
        .chain(markers =>
            fc.tuple(
                fc.constant(markers),
                fc
                    .uniqueArray(fc.constantFrom(...between), {
                        minLength: markers.length,
                        maxLength: markers.length
                    })
                    .map(chosen => chosen.toSorted((a, b) => a - b))
            )
        );

    it.prop([schedules])(
        "places a call's traces only where no other call's measuring overlaps it",
        ([markers, at]) => {
            const marked = read(placedAt(markers.map((marker, i) => [at[i], marker])));
            const indexOf = (bench: number, event: Marker['event'], group?: number): number =>
                markers.findIndex(
                    marker =>
                        marker.bench === bench &&
                        marker.event === event &&
                        (group == null || ('group' in marker && marker.group === group))
                );
            // Each call's interval, from its start to its end, by the markers' indices
            const intervals = new Map(
                markers
                    .filter(marker => marker.event === 'start')
                    .map(({ bench }) => [bench, [indexOf(bench, 'start'), indexOf(bench, 'end')]])
            );

            expect(marked.trace).toStrictEqual(parseTrace(output));
            const byNumber = (a: number, b: number): number => a - b;
            expect(Array.from(marked.benches.keys()).toSorted(byNumber)).toStrictEqual(
                Array.from(intervals.keys()).toSorted(byNumber)
            );
            for (const [bench, [from, to]] of intervals) {
                const call = expectPresent(marked.benches.get(bench));
                const overlapped = Array.from(intervals).some(
                    ([other, [otherFrom, otherTo]]) =>
                        other !== bench && otherFrom < to && from < otherTo
                );
                expect(call.groups).toStrictEqual([]);
                if (overlapped) {
                    expect(call.unplaced).toBe('overlapped');
                    expect(call.trace).toStrictEqual(marked.trace);
                    expect(call.timed).toBeUndefined();
                    continue;
                }

                const groups = markers.filter(m => m.bench === bench && m.event === 'timed').length;
                expect(call.unplaced).toBeNull();
                expect(call.trace).toStrictEqual(traceOf(at[from], at[to]));
                expect(call.timed).toStrictEqual(
                    Array.from({ length: groups }, (__, group) =>
                        traceOf(
                            at[indexOf(bench, 'timed', group)],
                            at[indexOf(bench, 'done', group)]
                        )
                    )
                );
            }
        }
    );

    /** Two overlapping calls, with mix's deoptimization in the first's timed rounds */
    const overlapping = placedAt([
        [0, start(0)],
        [0, start(1)],
        [mix, timed(0)],
        [afterMix, done(0)],
        [afterMix, end(0)],
        [afterMix, variants(0)],
        [END, end(1)],
        [END, variants(1)]
    ]);

    it("writes an overlapping call's check and variants as unchecked, and still fails a size", () => {
        const bench = expectPresent(read(overlapping).benches.get(0));
        const check = checkOf(bench);
        const [v8] = variantsV8(results, bench, log);
        // As the results' JSON writes them, where a null stays, and undefined doesn't
        // oxlint-disable-next-line unicorn/prefer-structured-clone -- The test is of what JSON writes
        const json = JSON.parse(JSON.stringify({ check, v8 })) as {
            check: V8Check;
            v8: VariantV8[];
        };

        expect(json.check).toStrictEqual({
            passed: false,
            deoptimizationsChecked: false,
            maxBytecodeSize: null,
            failures: check.failures
        });
        expect(json.check.failures.map(failure => failure.kind)).toStrictEqual(['over budget']);
        const deoptimizations = json.v8.flatMap(variant => variant.deoptimizations);
        expect(deoptimizations.length).toBeGreaterThan(0);
        expect(deoptimizations.map(deoptimization => deoptimization.timed)).toStrictEqual(
            deoptimizations.map(() => null)
        );

        expect(formatCheck(check, REPOSITORY, bench.unplaced)).toStrictEqual([
            '',
            'V8 check failed:',
            `  mix ${BENCH}:23:13, 874 B of bytecode, over Turbofan's 460 B, and considered for inlining into mixAll ${BENCH}:64:16`,
            "  Deoptimizations weren't checked: this call of bench() measured while another call of it did, and V8's traces don't say which call a deoptimization was in, so the timed rounds can't be placed among them."
        ]);
        const group: GroupResult = {
            ...results[0],
            variants: results[0].variants.map((variant, i) => ({ ...variant, v8: v8[i] }))
        };
        expect(
            formatVariants([group], { directory: REPOSITORY, isScript }).some(line =>
                line.includes('in the timed rounds')
            )
        ).toBe(false);
    });

    it('says that the buffered traces, rather than the overlap, kept the markers out of order', () => {
        const marked = read(overlapping, false);

        expect(marked.trace).toStrictEqual(parseTrace(output));
        for (const call of [0, 1]) {
            const bench = expectPresent(marked.benches.get(call));
            expect(bench.trace).toStrictEqual(marked.trace);
            expect(bench.timed).toBeUndefined();
            expect(bench.unplaced).toBe('buffered');
            expect(bench.groups).toStrictEqual(groupsOf(call));
            expect(formatCheck(checkOf(bench, 1000), REPOSITORY, bench.unplaced)).toStrictEqual([
                '',
                "V8 check passed: no hot function of the report is over Turbofan's limit.",
                "  Deoptimizations weren't checked: V8's traces reached stdout in chunks of the C runtime's buffer, as Node buffers it on Windows, so the timed rounds can't be placed among them."
            ]);
        }
    });

    it("says that the traced run didn't mark a call that it has no markers of", () => {
        const check = checkFunctions(reports, timedGroups(results, undefined), log, {
            limits: { ...LIMITS, maxInlinedBytecodeSize: 1000 },
            maxBytecodeSize: undefined,
            isScript
        });

        expect(check.deoptimizationsChecked).toBe(false);
        expect(formatCheck(check, REPOSITORY, 'unmarked')).toStrictEqual([
            '',
            "V8 check passed: no hot function of the report is over Turbofan's limit.",
            "  Deoptimizations weren't checked: the traced run has no markers of this call of bench(), so the timed rounds can't be placed among V8's traces."
        ]);
    });
});

describe('checkFunctions', () => {
    const listed = (
        version: string,
        filter?: RegExp
    ): { trace: V8Trace; reports: CollectedFunctions; log: FunctionLog } => {
        const { trace, logged } = traced(version);
        return {
            trace,
            reports: listedFunctions({ trace, logged, filter }),
            log: new FunctionLog(logged)
        };
    };

    it.each(VERSIONS)(
        "fails a function over Turbofan's limit that it considered inlining, on Node %s",
        version => {
            const { reports, log } = listed(version);

            const check = checkFunctions(reports, [], log, {
                limits: LIMITS,
                maxBytecodeSize: undefined,
                isScript
            });
            const [failure] = check.failures;

            expect(check.passed).toBe(false);
            expect(check.failures).toHaveLength(1);
            expect(failure.kind).toBe('over budget');
            expect(failure.function.name).toBe('mix');
            expect(failure.function.bytecodeSize).toBe(874);
            expect(
                failure.kind === 'over budget' && failure.consideredFor.map(fn => fn.name)
            ).toStrictEqual(['mixAll']);
        }
    );

    it('passes where V8 allows more bytecode, and nothing deoptimized in timed rounds', () => {
        const { reports, log } = listed('26.13.0');
        const limits = { ...LIMITS, maxInlinedBytecodeSize: 1000 };

        expect(
            checkFunctions(reports, [], log, { limits, maxBytecodeSize: undefined, isScript })
        ).toStrictEqual({
            passed: true,
            deoptimizationsChecked: true,
            maxBytecodeSize: null,
            failures: []
        });
    });

    it("says that it didn't check for deoptimizations without the timed rounds' traces", () => {
        const { reports, log } = listed('26.13.0');
        const check = checkFunctions(reports, undefined, log, {
            limits: LIMITS,
            maxBytecodeSize: undefined,
            isScript
        });

        expect(check.deoptimizationsChecked).toBe(false);
        expect(check.failures.map(failure => failure.kind)).toStrictEqual(['over budget']);
        expect(
            formatCheck({ ...check, passed: true, failures: [] }, REPOSITORY, 'buffered')
        ).toStrictEqual([
            '',
            "V8 check passed: no hot function of the report is over Turbofan's limit.",
            "  Deoptimizations weren't checked: V8's traces reached stdout in chunks of the C runtime's buffer, as Node buffers it on Windows, so the timed rounds can't be placed among them."
        ]);
    });

    it.prop([fc.constantFrom(...VERSIONS), fc.integer({ min: 1, max: 1000 })])(
        "fails each hot function of the script over the user's limit, and no other",
        (version, limit) => {
            const { reports, log } = listed(version);
            const check = checkFunctions(reports, [], log, {
                limits: { ...LIMITS, maxInlinedBytecodeSize: 1000 },
                maxBytecodeSize: limit,
                isScript
            });

            const hot = Array.from(reports.values()).filter(
                ({ position, topLevel, bytecodeSize, tiers, callers }) =>
                    position != null &&
                    isScript(position.url) &&
                    !topLevel &&
                    bytecodeSize != null &&
                    bytecodeSize > limit &&
                    (callers.length > 0 || tiers.some(({ tier }) => tier === 'TURBOFAN_JS'))
            );
            expect(check.failures.map(failure => failure.kind)).toStrictEqual(
                hot.map(() => 'over limit')
            );
            expect(check.failures.map(failure => failure.function.position)).toStrictEqual(
                hot.map(({ position }) => position)
            );
            expect(check.maxBytecodeSize).toBe(limit);
        }
    );

    it.prop([
        fc.constantFrom(...VERSIONS),
        fc.iterator(fc.boolean(), { minLength: Number.POSITIVE_INFINITY })
    ])(
        "fails each deoptimization of a listed function in a group's timed rounds",
        (version, chosen) => {
            const { trace, reports, log } = listed(version);
            const timed: V8Trace = {
                ...trace,
                deoptimizations: trace.deoptimizations.filter(() => chosen.next().value)
            };
            const check = checkFunctions(reports, [{ name: 'sums', trace: timed }], log, {
                limits: { ...LIMITS, maxInlinedBytecodeSize: 1000 },
                maxBytecodeSize: undefined,
                isScript
            });

            const failed = check.failures.reduce(
                (sum, failure) => sum + (failure.kind === 'deoptimized' ? failure.count : 0),
                0
            );
            expect(failed).toBe(timed.deoptimizations.filter(d => reports.has(d.function)).length);
            expect(check.passed).toBe(failed === 0);
        }
    );

    it('names each function that considered inlining one over the limit once, those described alike too', () => {
        // Two timer loops, which V8 names and places alike
        const loop = (address: string): LoggedFunction => ({
            function: address,
            name: '',
            topLevel: false,
            position: { url: '', line: 1, column: 20 },
            bytecodeSize: 72
        });
        const large: LoggedFunction = {
            function: '0x10',
            name: 'large',
            topLevel: false,
            position: { url: BENCH_URL, line: 3, column: 1 },
            bytecodeSize: 900
        };
        const considers = (
            address: string,
            reason = 'exceeds bytecode limit'
        ): TurbofanCompilation => ({
            function: address,
            name: '',
            osr: false,
            candidates: [{ ...large, inlined: false, reason }]
        });
        // The first loop considered it twice, for two reasons, and is named once
        const trace: V8Trace = {
            compilations: [],
            deoptimizations: [],
            turbofan: [
                considers('0x20'),
                considers('0x30'),
                considers('0x20', 'has optimization disabled')
            ]
        };
        const logged = new Map([large, loop('0x20'), loop('0x30')].map(fn => [fn.function, fn]));

        const check = checkFunctions(
            listedFunctions({ trace, logged }),
            [],
            new FunctionLog(logged),
            {
                limits: LIMITS,
                maxBytecodeSize: undefined,
                isScript
            }
        );

        const described = {
            name: '',
            topLevel: false,
            position: { url: '', line: 1, column: 20 },
            bytecodeSize: 72
        };
        expect(check.failures).toStrictEqual([
            {
                kind: 'over budget',
                function: {
                    name: 'large',
                    topLevel: false,
                    position: { url: BENCH_URL, line: 3, column: 1 },
                    bytecodeSize: 900
                },
                limit: 460,
                consideredFor: [described, described]
            }
        ]);
    });

    it('checks only the functions that the filter lists', () => {
        const { reports, log } = listed('26.13.0', /^sum$/u);

        expect(
            checkFunctions(reports, [], log, {
                limits: LIMITS,
                maxBytecodeSize: 1,
                isScript
            }).failures.map(failure => [failure.kind, failure.function.name])
        ).toStrictEqual([['over limit', 'sum']]);
    });

    it('writes each failure, those alike once with their count', () => {
        const { trace, reports, log } = listed('26.13.0');
        const twice: V8Trace = {
            ...trace,
            deoptimizations: trace.deoptimizations.filter(({ name }) => name === 'mix')
        };
        const check = checkFunctions(
            reports,
            [
                { name: 'sums', trace: twice },
                { name: 'sums', trace: twice }
            ],
            log,
            {
                limits: LIMITS,
                maxBytecodeSize: undefined,
                isScript
            }
        );

        expect(formatCheck(check, REPOSITORY, null)).toStrictEqual([
            '',
            'V8 check failed:',
            `  mix ${BENCH}:23:13, 874 B of bytecode, over Turbofan's 460 B, and considered for inlining into mixAll ${BENCH}:64:16`,
            `  mix ${BENCH}:23:13 deoptimized in Turbofan's code: not a Smi (eager), at ${BENCH}:24:15, in the timed rounds of sums ×2`
        ]);
        expect(
            formatCheck(
                { passed: true, deoptimizationsChecked: true, maxBytecodeSize: 400, failures: [] },
                REPOSITORY,
                null
            )
        ).toStrictEqual([
            '',
            "V8 check passed: no hot function of the report is over Turbofan's limit or 400 B, and none deoptimized in the timed rounds."
        ]);
    });
});

describe('Turbofan limits', () => {
    it('reads the limits that the flags set, as V8 prints them', async () => {
        const limits = expectPresent(await readInliningLimits(['--max-inlined-bytecode-size=600']));

        expect(limits.maxInlinedBytecodeSize).toBe(600);
        expect(limits.maxInlinedBytecodeSizeCumulative).toBeGreaterThan(0);
        expect(limits.maxInlinedBytecodeSizeSmall).toBeGreaterThan(0);
    });

    it("has none where V8 doesn't print one of the flags", () => {
        const help = [
            '        type: int  default: --max-inlined-bytecode-size=460',
            '        type: int  default: --max-inlined-bytecode-size-small=30'
        ].join('\n');

        expect(parseInliningLimits(help)).toBeNull();
        expect(
            parseInliningLimits(
                `${help}\r\n        type: int  default: --max-inlined-bytecode-size-cumulative=920\r\n`
            )
        ).toStrictEqual(LIMITS);
    });

    it('writes them in a line', () => {
        expect(formatLimits(LIMITS)).toBe(
            "Turbofan's limits, from V8's flags: 460 B of bytecode for a function that it inlines, 920 B for the functions that one compilation inlines, in all, and 30 B for a small function, which it inlines beyond that."
        );
        expect(formatLimits(null)).toBe("Turbofan's limits: node --v8-options didn't print them.");
    });
});

describe('functionPositions', () => {
    it('reads where a function starts, and a bound function its target, but not a builtin', async () => {
        // A script of a known source and URL, whose body starts on its third line
        // oxlint-disable-next-line typescript/no-implied-eval -- Compiles the functions whose positions are read
        const functions = new Function(
            'return [() => 1, { run(a) { return a; } }.run];\n//# sourceURL=positions.js'
        ) as () => Array<() => unknown>;
        const [arrow, method] = functions();

        expect(
            await functionPositions([arrow, method, arrow.bind(null), Math.random])
        ).toStrictEqual([
            { url: 'positions.js', line: 3, column: 9 },
            { url: 'positions.js', line: 3, column: 23 },
            { url: 'positions.js', line: 3, column: 9 },
            null
        ]);
    });
});
