// A group's result from its variants' rounds: the lead statistic, each
// variant's ratio to the reference and its interval, and the changes and
// position effects of the rounds. `measureGroup()` compares the rounds that
// it timed here, and `groupResultOf()` the rounds that another harness timed,
// as of a compiled language, so that both follow the same rules.
import { chooseLead, ratioByLead } from './lead.ts';
import {
    changesOf,
    medianInterval,
    pairedRatios,
    positionEffectOf,
    summarize
} from './statistics.ts';
import type {
    Change,
    GroupResult,
    Lead,
    RecordedGroup,
    RecordedVariant,
    Role,
    Summary,
    VariantResult
} from './types.ts';

/** What a group's result has of each variant before it's compared */
export interface Measured {
    name: string;
    role: Role;
    async: boolean;
    repetitions: number;
    samples: Float64Array;
    positions: Int32Array;
    summary: Summary;
    heapBytes: number | null;
    arrayBufferBytes: number | null;
}

/** A group's variants, measured, and what the comparison takes of the group */
export interface MeasuredGroup {
    name: string;
    lead: Lead | 'auto';
    timerResolution: number | null;
    variants: Measured[];
}

/**
 * Compares a group's variants with the first, the reference, by the lead
 * that `chooseLead()` chooses, and finds the changes in their rounds
 */
export function compareVariants({
    name,
    lead: set,
    timerResolution,
    variants
}: MeasuredGroup): GroupResult {
    const { lead, reason } = chooseLead(set, variants);
    // Of the variants together, as load changes the rounds of all of them
    const changes = changesOf(variants.map(variant => variant.samples));

    return {
        name,
        lead,
        leadReason: reason,
        rounds: variants[0].samples.length,
        timerResolution,
        change: changes.shared,
        variants: variants.map((variant, i) =>
            variantResult(variant, variants[0], lead, changes.variants[i])
        )
    };
}

/**
 * A variant's results, with its ratio to the reference by the lead, and its
 * change against the other variants, as `changesOf()` finds it
 */
function variantResult(
    measured: Measured,
    reference: Measured,
    lead: Lead,
    change: Change | null
): VariantResult {
    const { samples, positions, summary, role } = measured;
    const ratios = pairedRatios(samples, reference.samples);
    ratios.sort();

    const interval = role === 'reference' ? null : medianInterval(ratios);

    return {
        name: measured.name,
        role,
        async: measured.async,
        repetitions: measured.repetitions,
        samples: Array.from(samples),
        positions: Array.from(positions),
        summary,
        change,
        positionEffect: positionEffectOf(samples, positions),
        ratio:
            role === 'reference'
                ? 1
                : ratioByLead(lead, summary, reference.summary, ratios),
        interval: interval?.every(Number.isFinite) ? interval : null,
        heapBytes: measured.heapBytes,
        arrayBufferBytes: measured.arrayBufferBytes,
        v8: null
    };
}

/**
 * The result of a group that another harness timed, from each variant's
 * rounds, as `measureGroup()` compares the rounds that it times itself. The
 * first variant is the reference. The rounds are of every variant, each
 * once, and a variant's samples and positions are in the rounds' order, so
 * that its ratio to the reference in each round pairs its sample with the
 * reference's at the same index.
 *
 * The result's variants have no V8 report, and aren't async. benk checks
 * the rounds' shape, but not how they were timed: their order, the A/A copy
 * and the calibration are the harness's.
 *
 * @throws {TypeError} If the group has no variants, two of the same name, an
 * A/A copy first, or more than one A/A copy.
 * @throws {RangeError} If a variant has no rounds, or other rounds than the
 * first, a sample that isn't a finite time of 0 or more, a position that
 * isn't an index of the variants, or repetitions that aren't a positive
 * integer.
 */
export function groupResultOf(group: RecordedGroup): GroupResult {
    checkVariants(group);
    const count = group.variants.length;

    return compareVariants({
        name: group.name,
        lead: group.lead ?? 'auto',
        timerResolution: group.timerResolution ?? null,
        variants: group.variants.map((variant, i) => {
            checkRounds(group, variant, count);
            const samples = Float64Array.from(variant.samples);

            return {
                name: variant.name,
                role: roleOf(variant, i),
                async: false,
                repetitions: variant.repetitions,
                samples,
                positions: Int32Array.from(variant.positions),
                summary: summarize(samples),
                heapBytes: variant.heapBytes ?? null,
                arrayBufferBytes: variant.arrayBufferBytes ?? null
            };
        })
    });
}

function roleOf({ aa }: RecordedVariant, index: number): Role {
    if (index === 0) {
        return 'reference';
    }

    return aa ? 'aa' : 'variant';
}

/**
 * Checks that the group has variants, of different names, that the first
 * isn't an A/A copy, and that no more than one is
 *
 * @throws {TypeError} If it doesn't.
 */
function checkVariants({ name, variants }: RecordedGroup): void {
    const [reference] = variants;
    if (reference == null) {
        throw new TypeError(`Expected group "${name}" to have variants`);
    }
    if (reference.aa) {
        throw new TypeError(
            `Expected the first variant of group "${name}" to be the reference, got the A/A copy "${reference.name}"`
        );
    }

    const names = new Set<string>();
    let aa: RecordedVariant | null = null;
    for (const variant of variants) {
        if (names.has(variant.name)) {
            throw new TypeError(
                `Expected the variants of group "${name}" to have different names, but "${variant.name}" repeats`
            );
        }
        names.add(variant.name);

        // The report and the comparison of builds read only the first A/A
        // copy, as `measureGroup()` makes one
        if (variant.aa && aa != null) {
            throw new TypeError(
                `Expected group "${name}" to have one A/A copy or none, got "${aa.name}" and "${variant.name}"`
            );
        }
        if (variant.aa) {
            aa = variant;
        }
    }
}

/**
 * Checks that a variant has the first's rounds, each a time of 0 or more at
 * a position of the round, and a positive count of repetitions
 *
 * @throws {RangeError} If it doesn't.
 */
function checkRounds(
    { name, variants }: RecordedGroup,
    { name: variant, samples, positions, repetitions }: RecordedVariant,
    count: number
): void {
    const of = `variant "${variant}" of group "${name}"`;
    const rounds = variants[0].samples.length;

    if (rounds === 0) {
        throw new RangeError(`Expected ${of} to have rounds`);
    }
    if (samples.length !== rounds || positions.length !== rounds) {
        throw new RangeError(
            `Expected ${of} to have ${rounds} samples and positions, as the first variant has samples, got ${samples.length} and ${positions.length}`
        );
    }
    if (!Number.isInteger(repetitions) || repetitions < 1) {
        throw new RangeError(
            `Expected ${of} to have a positive integer of repetitions, got ${repetitions}`
        );
    }

    // By index rather than by value, as JSON writes NaN and Infinity as null,
    // and an array's hole reads as undefined, which are bad values too
    const sample = samples.findIndex(
        time => !(Number.isFinite(time) && time >= 0)
    );
    if (sample !== -1) {
        throw new RangeError(
            `Expected the samples of ${of} to be finite times of 0 or more, got ${samples[sample]}`
        );
    }
    const position = positions.findIndex(
        index => !(Number.isInteger(index) && index >= 0 && index < count)
    );
    if (position !== -1) {
        throw new RangeError(
            `Expected the positions of ${of} to be integers from 0 to ${count - 1}, got ${positions[position]}`
        );
    }
}
