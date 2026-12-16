// The ratios of a benchmark script's runs in several processes, which
// `--processes` makes: each variant's ratio in each process, their median,
// and their range. A process has one set of V8's tiering decisions, one heap
// layout and one order of loading, which all of its rounds share, so a
// variant's interval, of the rounds of one process, can't say how its ratio
// varies between processes.
//
// A process runs the whole script, so there are few of them, and their
// ratios are summarized by their median and range rather than an interval.
// The range of n processes' ratios is the widest interval of their order
// statistics: if the processes are alike and independent, it leaves out the
// median of the ratio's distribution between processes with a chance of
// 2 · 2⁻ⁿ, so it holds it with 75% confidence for 3 processes, 88% for 4,
// and 94% for 5. Two processes' range holds it with 50%, and their median
// would be the greater ratio, so they get none.
import { ratioByLead } from './lead.ts';
import { pairedRatios, quantile, sortedCopy } from './statistics.ts';
import type {
    GroupAcrossProcesses,
    GroupResult,
    Lead,
    Processes,
    ProcessRun,
    RunResult,
    VariantAcrossProcesses
} from './types.ts';

/**
 * A line of the file that a run of `--processes` records its results in,
 * for the process that started it: a call of `bench()`, by its number in
 * the run, from 0, and what the host records of its results. A run records
 * a line as each call ends, so that the file has the calls that ended
 * before one that fails.
 */
export function formatProcessRecord(call: number, recorded: object): string {
    return `${JSON.stringify([call, recorded])}\n`;
}

/**
 * What a run recorded of each call of `bench()`, by the call's number, from
 * the text of its file, as `formatProcessRecord()` wrote its lines. Calls
 * can end in another order than they started in, and a call that didn't
 * end has no record.
 */
export function parseProcessRecords<R>(text: string): R[] {
    const calls: R[] = [];
    for (const line of text.split('\n')) {
        if (line !== '') {
            // Written by `formatProcessRecord()`, in the run
            const [call, recorded] = JSON.parse(line) as [number, R];
            calls[call] = recorded;
        }
    }

    return calls;
}

/** The fewest processes whose ratios have a median */
const MEDIAN_PROCESSES = 3;

/**
 * A run's results with those of the script's runs in other processes, after
 * it, and each variant's ratio in every process, as `groupsAcrossProcesses()`
 * gives them
 *
 * @throws {Error} If a run's groups, or a group's variants, aren't the
 * first's, by their names and in their order, as when a script measures
 * other groups in another process.
 */
export function withProcesses(
    first: RunResult,
    runs: ProcessRun[]
): RunResult & { processes: Processes } {
    const groups = groupsAcrossProcesses([
        first.groups,
        ...runs.map(run => run.groups)
    ]);

    return { ...first, processes: { runs, groups } };
}

/**
 * Each group's variants' ratios in every process, of the groups that each
 * process measured, with their median, of 3 processes or more, and their
 * range. Compare fastest rounds only if every process does. A process
 * whose calls collect garbage or run in a slower tier can make the fastest
 * round unrepresentative. Recompute the other processes' ratios from their
 * paired rounds in that case, whichever process came first.
 *
 * @throws {Error} If there are no processes, or if a process's groups, or a
 * group's variants, aren't the first's, by their names and in their order,
 * as when a script measures other groups in another process.
 */
export function groupsAcrossProcesses(
    processes: GroupResult[][]
): GroupAcrossProcesses[] {
    const [first] = processes;
    if (first == null) {
        throw new Error('Expected the groups of one process or more');
    }
    for (let i = 1; i < processes.length; i++) {
        checkGroups(first, processes[i], i + 1);
    }

    return first.map((_, i) =>
        groupAcrossProcesses(processes.map(groups => groups[i]))
    );
}

/** A group's ratios in each process, by one statistic across all processes */
function groupAcrossProcesses(groups: GroupResult[]): GroupAcrossProcesses {
    const [{ name, variants }] = groups;
    const leads = groups.map(group => group.lead);
    const lead = leads.includes('median') ? 'median' : 'fastest';

    return {
        name,
        lead,
        leads,
        variants: variants.map((_, i) =>
            variantAcrossProcesses(groups, i, lead)
        )
    };
}

/** The ratios of a group's variant, by its index, in each process */
function variantAcrossProcesses(
    groups: GroupResult[],
    index: number,
    lead: Lead
): VariantAcrossProcesses {
    const { name, role } = groups[0].variants[index];
    const ratios = groups.map(group => ratioIn(group, index, lead));
    const sorted = ratios.every(ratio => ratio != null)
        ? sortedCopy(ratios)
        : null;

    return {
        name,
        role,
        ratios,
        intervals: groups.map(group => group.variants[index].interval),
        median:
            sorted != null && sorted.length >= MEDIAN_PROCESSES
                ? quantile(sorted, 0.5)
                : null,
        range: sorted == null ? null : [sorted[0], sorted[sorted.length - 1]]
    };
}

/**
 * A variant's ratio in a process by a lead: its own ratio, where the
 * process's group leads with it, or else from the process's rounds
 */
function ratioIn(group: GroupResult, index: number, lead: Lead): number | null {
    const variant = group.variants[index];
    if (group.lead === lead || variant.role === 'reference') {
        return variant.ratio;
    }

    const [reference] = group.variants;
    const ratios = pairedRatios(variant.samples, reference.samples);
    ratios.sort();

    return ratioByLead(lead, variant.summary, reference.summary, ratios);
}

/**
 * Checks that a process measured the first's groups, with the same
 * variants, by their names and in their order
 *
 * @throws {Error} If it didn't, naming the first group that differs.
 */
function checkGroups(
    first: GroupResult[],
    other: GroupResult[],
    number: number
): void {
    const expected = first.map(describeGroup);
    const got = other.map(describeGroup);
    const count = Math.max(expected.length, got.length);

    for (let i = 0; i < count; i++) {
        if (expected.at(i) !== got.at(i)) {
            throw new Error(
                `Expected process ${number} to measure the groups of the first, with the same variants, got ${got.at(i) ?? 'no group'} where the first has ${expected.at(i) ?? 'none'}`
            );
        }

        const variants = first[i].variants;
        if (
            other[i].variants.some(
                (variant, j) => variant.role !== variants[j].role
            )
        ) {
            throw new Error(
                `Expected process ${number} to use the same variant roles for ${expected[i]}`
            );
        }
    }
}

/** A group's name and its variants' names, as an error names them */
function describeGroup({ name, variants }: GroupResult): string {
    const names = variants.map(variant => JSON.stringify(variant.name));

    return `${JSON.stringify(name)} of ${names.join(', ')}`;
}
