// The results of rounds that another harness timed, as `groupResultOf()` and
// `groupsAcrossProcesses()` compare them. Rounds that `measureGroup()` timed
// with the fake runtime, given back as recorded rounds, must compare as
// `measureGroup()` compared them.
import { describe, expect } from 'hypotes';
import { fc, it } from 'hypotes/fast-check';
import {
    groupResultOf,
    groupsAcrossProcesses,
    measureGroup,
    measureGroups,
    type GroupResult,
    type RecordedGroup,
    type RecordedVariant
} from '@snovader/benk';
import { withProcesses } from '#source/core/processes';
import { FakeRuntime } from './fake-runtime.ts';

const QUICK = { rounds: 6, warmupRounds: 1, sampleTime: 0.01 };

/** A group's result as recorded rounds, as a harness would write them */
function recorded(result: GroupResult): RecordedGroup {
    return {
        name: result.name,
        timerResolution: result.timerResolution,
        variants: result.variants.map(variant => ({
            name: variant.name,
            aa: variant.role === 'aa',
            repetitions: variant.repetitions,
            samples: variant.samples,
            positions: variant.positions,
            heapBytes: variant.heapBytes,
            arrayBufferBytes: variant.arrayBufferBytes
        }))
    };
}

/** A recorded group of two variants of `rounds` rounds, in alternating order */
function pair(rounds: number, other: Partial<RecordedVariant> = {}): RecordedGroup {
    const positions = Array.from({ length: rounds }, (_, round) => round % 2);

    return {
        name: 'pair',
        variants: [
            { name: 'a', repetitions: 10, samples: new Array<number>(rounds).fill(50), positions },
            {
                name: 'b',
                repetitions: 10,
                samples: new Array<number>(rounds).fill(100),
                positions: positions.map(position => 1 - position),
                ...other
            }
        ]
    };
}

/** A group as JSON gives it back, which writes NaN and Infinity as null */
function parsed(group: RecordedGroup): RecordedGroup {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- structuredClone() keeps NaN, which JSON writes as null
    return JSON.parse(JSON.stringify(group)) as RecordedGroup;
}

describe('groupResultOf', () => {
    it.prop([
        fc.array(fc.integer({ min: 5, max: 3000 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 4096 }),
        fc.constantFrom<Array<'auto' | 'fastest' | 'median'>>('auto', 'fastest', 'median')
    ])(
        'compares rounds that measureGroup() timed as measureGroup() compared them',
        async (times, bytes, lead) => {
            const runtime = new FakeRuntime();
            const result = await measureGroup(
                {
                    name: 'calls',
                    lead,
                    variants: times.map((nanoseconds, i) =>
                        runtime.variant(`v${i}`, nanoseconds, bytes)
                    )
                },
                { ...QUICK, runtime }
            );

            expect(groupResultOf({ ...recorded(result), lead })).toStrictEqual(result);
        }
    );

    it.each([
        ['one round', [0]],
        ['a fixed order', [0, 0, 0]],
        ['a partial rotation', [0, 2]]
    ])('compares samples from %s without inferring a position effect', (_, starts) => {
        const variants = [0, 1, 2].map(index => ({
            name: String(index),
            repetitions: 10,
            samples: starts.map(() => 10 * (index + 1)),
            positions: starts.map(start => (start + index) % 3)
        }));
        const result = groupResultOf({ name: 'partial rotation', variants });

        expect(result.variants.map(variant => variant.ratio)).toStrictEqual([1, 2, 3]);
        expect(result.variants.map(variant => variant.positionEffect)).toStrictEqual([
            null,
            null,
            null
        ]);
    });

    it('takes the first variant as the reference, and leaves out what the harness gave none of', () => {
        const result = groupResultOf(pair(8));
        const [a, b] = result.variants;

        expect([a.role, b.role]).toStrictEqual(['reference', 'variant']);
        expect([a.ratio, b.ratio]).toStrictEqual([1, 2]);
        expect(b.interval).toStrictEqual([2, 2]);
        expect([b.heapBytes, b.arrayBufferBytes, b.v8, b.async]).toStrictEqual([
            null,
            null,
            null,
            false
        ]);
        expect([result.rounds, result.timerResolution, result.lead]).toStrictEqual([
            8,
            null,
            'fastest'
        ]);
    });

    it('leads with the median round where a call allocates 1 KiB or more', () => {
        const result = groupResultOf(pair(8, { heapBytes: 1024 }));

        expect([result.lead, result.leadReason]).toStrictEqual(['median', 'allocating calls']);
    });

    it('rejects a group without variants, with two of the same name, or with an A/A copy first', () => {
        expect(() => groupResultOf({ name: 'none', variants: [] })).toThrow(TypeError);
        expect(() => groupResultOf(pair(8, { name: 'a' }))).toThrow(
            new TypeError(
                'Expected the variants of group "pair" to have different names, but "a" repeats'
            )
        );

        const [a, b] = pair(8).variants;
        expect(() => groupResultOf({ name: 'pair', variants: [{ ...a, aa: true }, b] })).toThrow(
            TypeError
        );
        expect(() =>
            groupResultOf({
                name: 'pair',
                variants: [a, { ...b, aa: true }, { ...b, name: 'c', aa: true }]
            })
        ).toThrow(
            new TypeError('Expected group "pair" to have one A/A copy or none, got "b" and "c"')
        );
    });

    it.each([
        ['no rounds', pair(0), 'Expected variant "a" of group "pair" to have rounds'],
        [
            'other rounds than the first',
            pair(8, { samples: new Array<number>(7).fill(100) }),
            'Expected variant "b" of group "pair" to have 8 samples and positions, as the first variant has samples, got 7 and 8'
        ],
        [
            'a negative time',
            pair(8, { samples: [100, 100, -1, 100, 100, 100, 100, 100] }),
            'Expected the samples of variant "b" of group "pair" to be finite times of 0 or more, got -1'
        ],
        [
            'a time that is not finite',
            pair(8, { samples: [100, 100, 100, 100, 100, 100, 100, Number.NaN] }),
            'Expected the samples of variant "b" of group "pair" to be finite times of 0 or more, got NaN'
        ],
        [
            'a time that JSON wrote as null',
            parsed(pair(8, { samples: [100, 100, 100, 100, 100, 100, 100, Number.NaN] })),
            'Expected the samples of variant "b" of group "pair" to be finite times of 0 or more, got null'
        ],
        [
            'a missing time',
            pair(8, { samples: new Array<number>(8).fill(100, 0, 7) }),
            'Expected the samples of variant "b" of group "pair" to be finite times of 0 or more, got undefined'
        ],
        [
            'a position past the variants',
            pair(8, { positions: [0, 1, 2, 0, 1, 0, 1, 0] }),
            'Expected the positions of variant "b" of group "pair" to be integers from 0 to 1, got 2'
        ],
        [
            'a position that JSON wrote as null',
            parsed(pair(8, { positions: [0, 1, 0, 1, 0, 1, 0, Number.NaN] })),
            'Expected the positions of variant "b" of group "pair" to be integers from 0 to 1, got null'
        ],
        [
            'a missing position',
            pair(8, { positions: new Array<number>(8).fill(0, 0, 7) }),
            'Expected the positions of variant "b" of group "pair" to be integers from 0 to 1, got undefined'
        ],
        [
            'repetitions that are not a positive integer',
            pair(8, { repetitions: 0.5 }),
            'Expected variant "b" of group "pair" to have a positive integer of repetitions, got 0.5'
        ]
    ])('rejects a variant with %s', (_, group, message) => {
        expect(() => groupResultOf(group)).toThrow(new RangeError(message));
    });
});

describe('groupsAcrossProcesses', () => {
    it.prop([fc.shuffledSubarray([990, 1010, 1020, 1030, 1040], { minLength: 5 })])(
        'keeps the same median and range across process orders at the lead threshold',
        times => {
            const processes = times.map(time => [
                groupResultOf(pair(6, { samples: [40, time, time, time, time, time] }))
            ]);
            const [group] = groupsAcrossProcesses(processes);
            const other = group.variants[1];

            expect(group.lead).toBe('median');
            expect(other.ratios).toStrictEqual(times.map(time => time / 50));
            expect(other.median).toBe(1020 / 50);
            expect(other.range).toStrictEqual([990 / 50, 1040 / 50]);
        }
    );

    it('rejects different A/A roles even if the variant names match', () => {
        const first = groupResultOf(pair(6));
        const other = groupResultOf(pair(6, { aa: true }));
        expect(() => groupsAcrossProcesses([[first], [other]])).toThrow(/same variant roles/);
    });

    it.prop([fc.array(fc.integer({ min: 5, max: 3000 }), { minLength: 1, maxLength: 5 })])(
        "gives each variant's ratios in each process as a run's processes give them",
        async times => {
            const runs = [];
            for (const nanoseconds of times) {
                const runtime = new FakeRuntime();
                const group = {
                    name: 'pair',
                    variants: [runtime.variant('base', 50), runtime.variant('other', nanoseconds)]
                };
                runs.push(await measureGroups([group], { ...QUICK, runtime }));
            }
            const [first, ...others] = runs;

            const expected = withProcesses(first, others).processes.groups;
            const fromRecorded = runs.map(run =>
                run.groups.map(group => groupResultOf(recorded(group)))
            );

            expect(groupsAcrossProcesses(fromRecorded)).toStrictEqual(expected);
        }
    );

    it('rejects no processes, and a process whose groups differ from the first', () => {
        const groups = [groupResultOf(pair(8))];
        const other = [groupResultOf({ ...pair(8), name: 'other' })];

        expect(() => groupsAcrossProcesses([])).toThrow(
            new Error('Expected the groups of one process or more')
        );
        expect(() => groupsAcrossProcesses([groups, other])).toThrow(
            new Error(
                'Expected process 2 to measure the groups of the first, with the same variants, got "other" of "a", "b" where the first has "pair" of "a", "b"'
            )
        );
    });
});
