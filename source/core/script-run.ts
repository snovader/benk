// The run of a benchmark script, which each entry point's `bench()` and
// `compareBuilds()` make: what a process does with the groups, in which
// order, by what its run is for. It's the same in each host, so it's here
// once, and takes from a `ScriptHost` what only the host can do: print,
// write a file, run the script again. An option that a host can't carry out
// is an error in its `bench()`, before the run.
import { withComparison, type Comparison } from './builds.ts';
import {
    measureAndPrint,
    type BenchOptions,
    type CommandOptions,
    type PrintedRunOptions
} from './command-line.ts';
import { withProcesses } from './processes.ts';
import {
    describeBuilds,
    formatBuilds,
    formatJson,
    formatProcesses
} from './report.ts';
import type { Group, ProcessRun, RunResult, Runtime } from './types.ts';

/**
 * What a process's run of the script is for:
 *
 * - `first`: the run that the user started, which prints the tables, writes
 *   the JSON, and calls `after`.
 * - `repeat`: a run of `--processes` after the first, which measures as the
 *   first did, and records its results for the process that started it. It
 *   prints nothing, writes no JSON, and doesn't call `after`.
 * - `traced`: the traced run of `--v8-report`, which only measures, for
 *   V8's traces of it.
 */
export type RunRole = 'first' | 'repeat' | 'traced';

/** What a traced run of the script adds to a run's results */
export interface TracedScript {
    /** The results with V8's report */
    result: RunResult;
    /** The report's lines */
    lines: string[];
}

/** What a host does for the run of a benchmark script */
export interface ScriptHost {
    role: RunRole;
    /** Prints a line to stdout */
    print(line: string): void;
    /** Prints a line to stderr, where the tables go for `--json -` */
    printError(line: string): void;
    /** Writes text to stdout, as it is */
    write(text: string): void;
    /**
     * Checks that the file of `--json` can be written, before the run
     * rather than after it, when a mistyped path would lose the
     * measurements
     *
     * @throws {Error} If it can't.
     */
    checkJsonFile(path: string): void | Promise<void>;
    /** Writes the results' JSON to the file of `--json` */
    writeJsonFile(path: string, json: string): void | Promise<void>;
    /**
     * Measures the groups in the traced run, with what the host's report
     * needs of it, as markers among V8's traces
     */
    measureTraced(
        groups: Iterable<Group>,
        options: PrintedRunOptions,
        runtime: Runtime
    ): Promise<RunResult>;
    /**
     * Records a call's results for the process that started this one, or
     * nothing if none reads them. A repeat run has it. A first run has it
     * where another program started it to run the script in several
     * processes, as benk-d8 does, since d8 can't.
     */
    record?(result: RunResult): void;
    /**
     * Checks, before measuring, that the host can run the script again, as
     * `--processes` and `--v8-report` ask
     *
     * @throws {Error} If it can't.
     */
    prepare?(): void;
    /**
     * Runs the script in the other processes of `--processes`, and returns
     * the results of this call in each. A host without it rejects
     * `--processes` of more than 1 before the run.
     */
    otherProcesses?(): Promise<ProcessRun[]>;
    /**
     * Runs the script again with V8's traces, for `--v8-report`. A host
     * without it rejects the option before the run.
     */
    traceScript?(result: RunResult): Promise<TracedScript>;
    /**
     * What the host does with the results once they're written and printed,
     * before `after`, as Node sets the exit code of a failed check
     */
    conclude?(result: RunResult): void;
}

/** A run of a benchmark script's groups */
export interface ScriptRun {
    /** The script's options, from its command line */
    command: CommandOptions;
    /** The options that measure and describe the run, as the host has them */
    measure: PrintedRunOptions;
    /** What the script gave `bench()` */
    options: BenchOptions;
    runtime: Runtime;
    host: ScriptHost;
    /** The comparison of builds whose pairs the groups are, or none */
    comparison?: Comparison;
}

/**
 * Runs a benchmark script's groups, as the host's `bench()` describes, and
 * compares builds, if the groups are of their pairs.
 *
 * A first run prints a description of the run, measures each group and
 * prints its table, and then:
 *
 * 1. with `--processes` of more than 1, takes the other processes' results
 *    from the host, and prints each variant's ratio in each;
 * 2. prints the table of the builds, if it compares them;
 * 3. with `--v8-report`, takes V8's report from the host;
 * 4. writes the JSON, also if one of the steps before threw, with the
 *    results that it had by then;
 * 5. prints V8's report, records the results, if the host does, and calls
 *    `after`.
 *
 * @throws {RangeError} If an option is out of its range.
 * @throws {TypeError} If a group has no variants, or two of the same name.
 * @throws {Error} If the JSON's file can't be written, or the host can't
 * run the script again, which it checks before it measures, if the
 * runtime's clock reads no time, if a variant throws, with its error as the
 * cause, as the host's steps throw, or if `after` throws, with its error.
 */
export async function runScript(
    groups: Iterable<Group>,
    { command, measure, options, runtime, host, comparison }: ScriptRun
): Promise<RunResult> {
    if (host.role === 'traced') {
        // The process that runs this one prints the report, and the results
        const result = await host.measureTraced(groups, measure, runtime);
        return compared(result, comparison);
    }

    const preface = prefaceOf(comparison, measure.aa);
    if (host.role === 'repeat') {
        // Formats the tables, as the first process does between groups, and
        // drops them: the first process prints, and writes the results
        const measured = await measureAndPrint(
            groups,
            measure,
            runtime,
            drop,
            preface
        );
        const result = compared(measured, comparison);
        host.record?.(result);
        return result;
    }

    const { json } = command;
    const toStdout = json === '-';
    const print =
        options.print ??
        (toStdout
            ? (line: string) => host.printError(line)
            : (line: string) => host.print(line));
    if (json != null && !toStdout) {
        await host.checkJsonFile(json);
    }
    host.prepare?.();

    const measured = await measureAndPrint(
        groups,
        measure,
        runtime,
        print,
        preface
    );

    // The comparison in this process, which the JSON has if the others fail
    let result = compared(measured, comparison);
    let report: string[] = [];
    try {
        const runs =
            command.processes > 1 ? await host.otherProcesses?.() : undefined;
        if (runs != null) {
            const repeated = withProcesses(measured, runs);
            result = compared(repeated, comparison);
            if (comparison == null) {
                printLines(print, formatProcesses(repeated.processes));
            }
        }
        if (result.builds != null) {
            printLines(print, formatBuilds(result.builds));
        }
        if (command.v8Report && host.traceScript != null) {
            ({ result, lines: report } = await host.traceScript(result));
        }
    } finally {
        if (toStdout) {
            (options.write ?? (text => host.write(text)))(formatJson(result));
        } else if (json != null) {
            await host.writeJsonFile(json, formatJson(result));
        }
    }

    printLines(print, report);
    host.conclude?.(result);
    host.record?.(result);
    await options.after?.(print, result);

    return result;
}

/** The results with the comparison of builds, if the run compares them */
function compared(
    result: RunResult,
    comparison: Comparison | undefined
): RunResult {
    return comparison == null ? result : withComparison(result, comparison);
}

/**
 * The lines after a run's description: of the builds that it compares, by
 * their modules as the command line named them, or none
 */
function prefaceOf(comparison: Comparison | undefined, aa: boolean): string[] {
    if (comparison == null) {
        return [];
    }

    const { base, head } = comparison.builds;
    return [
        describeBuilds(
            { base: base.module, head: head.module },
            comparison.first,
            aa
        )
    ];
}

function printLines(print: (line: string) => void, lines: string[]): void {
    for (const line of lines) {
        print(line);
    }
}

/** Prints nothing, as a repeat run does */
function drop(): void {
    // The first process prints
}
