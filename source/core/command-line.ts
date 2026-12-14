// What each entry point's `bench()` shares: a benchmark script's options,
// read from its command-line arguments, and the run that prints its
// description and each group's table. It reads no host's arguments and
// prints to no host's output itself: Node's `bench()` passes
// `process.argv`'s arguments and the console, and d8's passes its
// `arguments` and `print()`.
import {
    readArguments,
    withoutArguments,
    type ArgumentSpec
} from './arguments.ts';
import {
    measureGroups,
    DEFAULT_OPTIONS,
    type MeasureOptions
} from './measure.ts';
import { describeRun, formatGroup } from './report.ts';
import type { BuildName, Group, RunResult, Runtime } from './types.ts';

/** The options of a benchmark script, from its command line */
export interface CommandOptions {
    rounds: number;
    warmupRounds: number;
    sampleTime: number;
    aa: boolean;
    heap: boolean;
    /** Selects groups by name, or none if all of them */
    filter: RegExp | undefined;
    /** Where to write the results as JSON: a path, `-` for stdout, or none */
    json: string | undefined;
    /**
     * The processes to measure in: this one, and as many more less one, each
     * of which runs the script again, after this one has measured, as
     * `--processes` asks. 1 by default.
     */
    processes: number;
    /**
     * The module of the build to compare with, as `--base` names it: a
     * path from the working directory, or none
     */
    base: string | undefined;
    /** The module of the build that's compared with base, as `--head` names it */
    head: string | undefined;
    /**
     * Whether to run the script again with V8's traces, after measuring,
     * and print a report of its hot functions, as `--v8-report` asks, and
     * each of the options below
     */
    v8Report: boolean;
    /** Selects the functions of V8's report by name, or none if all of them */
    v8Filter: RegExp | undefined;
    /**
     * Whether to check the functions of V8's report against Turbofan's
     * limits, and for deoptimizations in the timed rounds, and fail the run
     * if one fails, as `--v8-check` or `--v8-max-bytecode` asks
     */
    v8Check: boolean;
    /**
     * The user's limit on the bytecode of a hot function, in bytes, which
     * the check checks too, or none
     */
    v8MaxBytecode: number | undefined;
}

/** How `bench()` runs, for a script that runs it other than from the shell */
export interface BenchOptions {
    /**
     * The command-line arguments, which each entry point's `bench()` reads
     * from its host by default: `process.argv.slice(2)` in Node, and d8's
     * `arguments`
     */
    args?: string[];
    /**
     * The runtime that times the variants: `NodeRuntime` by default in
     * Node, and `D8Runtime` in d8
     */
    runtime?: Runtime;
    /**
     * Prints a line of the tables: to stdout by default, or to stderr when
     * the JSON goes to stdout
     */
    print?: (line: string) => void;
    /** Writes the JSON to stdout, when `--json -` asks for it */
    write?: (text: string) => void;
    /**
     * Prints what the script adds to the tables, such as a table of sizes,
     * with the `print` that printed them: `bench()` calls it last, with
     * the results too, and awaits it. A script that prints with the
     * console instead has to find out itself whether `--json -` moved the
     * tables to stderr. The traced run of `--v8-report` prints nothing, so
     * it doesn't call it.
     */
    after?: AfterBench;
}

/** What `bench()` calls after a run, with where it printed, and the results */
export type AfterBench = (
    print: (line: string) => void,
    result: RunResult
) => void | Promise<void>;

/** The options of a run that `measureAndPrint()` measures and describes */
export type PrintedRunOptions = Required<MeasureOptions> &
    Pick<CommandOptions, 'filter'>;

/** The command line's options, by their names as arguments */
const OPTIONS: ArgumentSpec = {
    values: new Set([
        'rounds',
        'warmup-rounds',
        'sample-ms',
        'filter',
        'json',
        'processes',
        'base',
        'head',
        'v8-filter',
        'v8-max-bytecode'
    ]),
    flags: new Set(['aa', 'heap', 'v8-report', 'v8-check'])
};

/**
 * Reads a benchmark script's options from its command-line arguments:
 *
 * - `--rounds <n>`: the timed rounds, at least, 31 by default
 * - `--warmup-rounds <n>`: 10 by default
 * - `--sample-ms <ms>`: the time of one variant's round, 1 by default
 * - `--filter <regex>`: selects groups by name
 * - `--json <path>`: writes the results as JSON to a file, or to stdout for
 *   `-`, when the tables go to stderr
 * - `--processes <n>`: measures in n processes, 1 by default: this one, and
 *   then the script run again in n − 1 more, and prints each variant's
 *   ratio in each
 * - `--base <module>` and `--head <module>`: the builds that
 *   `compareBuilds()` compares, by their modules' paths
 * - `--no-aa`: leaves out the A/A copy of each group's first variant
 * - `--no-heap`: leaves out the counts of bytes allocated, on the heap and
 *   in array buffers
 * - `--v8-report`: runs the script again with V8's traces, and prints a
 *   report of its hot functions
 * - `--v8-filter <regex>`: selects the functions of V8's report by name,
 *   and implies `--v8-report`
 * - `--v8-check`: checks the functions of V8's report, and fails the run if
 *   one fails, and implies `--v8-report`
 * - `--v8-max-bytecode <bytes>`: a limit on the bytecode of a hot function,
 *   which the check checks too, and implies `--v8-check`
 *
 * It reads them as Node's `parseArgs()` does, on any runtime.
 *
 * @throws {TypeError} If an argument isn't one of the options, or an option
 * has no value.
 * @throws {RangeError} If a number is out of its range.
 * @throws {SyntaxError} If a filter isn't a regular expression.
 */
export function parseOptions(args: string[]): CommandOptions {
    const { values, flags } = readArguments(args, OPTIONS);
    const v8MaxBytecode = maxBytecodeOption(values.get('v8-max-bytecode'));
    const v8Check = (flags.get('v8-check') ?? false) || v8MaxBytecode != null;

    return {
        rounds: integerOption(
            values.get('rounds'),
            '--rounds',
            1,
            DEFAULT_OPTIONS.rounds
        ),
        warmupRounds: integerOption(
            values.get('warmup-rounds'),
            '--warmup-rounds',
            0,
            DEFAULT_OPTIONS.warmupRounds
        ),
        sampleTime: sampleTimeOption(values.get('sample-ms')),
        aa: flags.get('aa') ?? DEFAULT_OPTIONS.aa,
        heap: flags.get('heap') ?? DEFAULT_OPTIONS.heap,
        filter: filterOption(values.get('filter'), '--filter'),
        json: values.get('json'),
        processes: integerOption(values.get('processes'), '--processes', 1, 1),
        base: values.get('base'),
        head: values.get('head'),
        v8Report:
            (flags.get('v8-report') ?? false) ||
            values.get('v8-filter') != null ||
            v8Check,
        v8Filter: filterOption(values.get('v8-filter'), '--v8-filter'),
        v8Check,
        v8MaxBytecode
    };
}

/**
 * A script's arguments without some of its options, by their names without
 * `--`, as `withoutArguments()` leaves them out: for a run of the script
 * that another process carries those options out for, as benk-d8 does
 *
 * @throws {TypeError} If an argument isn't an option, as `parseOptions()`
 * throws.
 */
export function withoutOptions(args: string[], names: string[]): string[] {
    return withoutArguments(args, OPTIONS, new Set(names));
}

/** The options of the command line that measure and describe a run */
export function printedRunOptions({
    rounds,
    warmupRounds,
    sampleTime,
    aa,
    heap,
    filter
}: CommandOptions): PrintedRunOptions {
    return { rounds, warmupRounds, sampleTime, aa, heap, filter };
}

/**
 * Measures the groups as `measureGroups()` does, and prints what each
 * entry point's `bench()` prints: a description of the run first, with the
 * lines of `preface` after it, and then each group's table as soon as it's
 * measured
 *
 * @throws {RangeError} If an option is out of its range.
 * @throws {TypeError} If a group has no variants, or two of the same name.
 * @throws {Error} If the runtime's clock reads no time, or if a variant
 * throws, with its error as the cause.
 */
export function measureAndPrint(
    groups: Iterable<Group>,
    options: PrintedRunOptions,
    runtime: Runtime,
    print: (line: string) => void,
    preface: string[] = []
): Promise<RunResult> {
    print(
        describeRun(runtime.description, {
            ...options,
            filter: options.filter?.source ?? ''
        })
    );
    for (const line of preface) {
        print(line);
    }

    return measureGroups(
        groups,
        {
            ...options,
            onGroup: group => {
                for (const line of formatGroup(group)) {
                    print(line);
                }
            }
        },
        runtime
    );
}

/**
 * The modules of the two builds that `compareBuilds()` compares, from the
 * command line
 *
 * @throws {TypeError} If `--base` or `--head` is missing or empty.
 */
export function buildsToCompare({
    base,
    head
}: Pick<CommandOptions, 'base' | 'head'>): Record<BuildName, string> {
    if (!base || !head) {
        throw new TypeError(
            `Expected --base and --head to name the modules of the builds to compare, as --base ../main/dist/index.js --head dist/index.js, got ${describeBuild('--base', base)} and ${describeBuild('--head', head)}`
        );
    }

    return { base, head };
}

/**
 * Checks that a script that calls `bench()` wasn't given builds to compare,
 * which only `compareBuilds()` compares
 *
 * @throws {TypeError} If it was.
 */
export function checkNoBuilds({
    base,
    head
}: Pick<CommandOptions, 'base' | 'head'>): void {
    if (base != null || head != null) {
        throw new TypeError(
            `Expected no --base or --head for bench(), which measures the groups that it's given: compareBuilds() compares two builds`
        );
    }
}

function describeBuild(option: string, value: string | undefined): string {
    return value == null
        ? `no ${option}`
        : `${option} ${JSON.stringify(value)}`;
}

function filterOption(
    value: string | undefined,
    name: string
): RegExp | undefined {
    if (value == null) {
        return undefined;
    }

    try {
        return new RegExp(value, 'u');
    } catch (error) {
        throw new SyntaxError(
            `Expected ${name} to be a regular expression, got ${value}`,
            { cause: error }
        );
    }
}

function integerOption(
    value: string | undefined,
    name: string,
    least: number,
    otherwise: number
): number {
    return value == null ? otherwise : integerOf(value, name, least);
}

function maxBytecodeOption(value: string | undefined): number | undefined {
    return value == null ? undefined : integerOf(value, '--v8-max-bytecode', 1);
}

/**
 * An option's integer
 *
 * @throws {RangeError} If it isn't one, or is less than `least`.
 */
function integerOf(value: string, name: string, least: number): number {
    // Digits only, as Number() reads an empty string as 0
    const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isInteger(number) || number < least) {
        throw new RangeError(
            `Expected ${name} to be an integer of at least ${least}, got ${value}`
        );
    }

    return number;
}

function sampleTimeOption(value: string | undefined): number {
    const number = value == null ? DEFAULT_OPTIONS.sampleTime : Number(value);
    if (!(number > 0 && number < Infinity)) {
        throw new RangeError(
            `Expected --sample-ms to be a positive number, got ${value}`
        );
    }

    return number;
}
