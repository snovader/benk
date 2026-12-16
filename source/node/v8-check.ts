// The check of `--v8-check`, of the functions that V8's report lists, which
// fails the run in CI: a function of the script too large for Turbofan to
// inline, where it tried, one over the user's own limit, and code that
// deoptimized while a group's rounds were timed.
import type {
    GroupResult,
    InliningLimits,
    V8Check,
    V8DeoptimizationFailure,
    V8FunctionReport,
    V8SizeFailure
} from '#source/core/types';
import type { TracedBench } from './traced-markers.ts';
import {
    describedFunction,
    sameFunctions,
    Counter,
    type CollectedFunctions,
    type FunctionLog
} from './v8-functions.ts';
import type { V8Trace } from './v8-trace.ts';

/** The traces of a group's timed rounds */
export interface TimedGroup {
    name: string;
    trace: V8Trace;
}

/**
 * The traces of each group's timed rounds of a `bench()` call, by the
 * results' groups, or none where the markers don't place them, or the traced
 * run has no markers of the call
 */
export function timedGroups(
    groups: GroupResult[],
    bench: TracedBench | undefined
): TimedGroup[] | undefined {
    return bench?.timed?.map((trace, i) => ({
        name: groups.at(i)?.name ?? '',
        trace
    }));
}

/** What the check compares the functions with */
export interface CheckOptions {
    limits: InliningLimits;
    /** The user's limit of `--v8-max-bytecode`, or none */
    maxBytecodeSize: number | undefined;
    /** Whether a script is the benchmark's, as the report tells them */
    isScript: (url: string) => boolean;
}

/**
 * Checks the functions that the report lists, and fails:
 *
 * - **over budget**: a function of the script whose bytecode is over
 *   `--max-inlined-bytecode-size`, which a Turbofan compilation considered
 *   inlining, as it does a function that optimized code calls, and so
 *   couldn't;
 * - **over limit**: a function of the script whose bytecode is over the
 *   user's limit, which Turbofan compiled, or considered inlining;
 * - **deoptimized**: a deoptimization of a listed function's code in a
 *   group's timed rounds, after its warm-up, when its rounds' times were
 *   taken.
 *
 * A script's top level, which isn't inlined, isn't checked for its size.
 * Without the traces of the timed rounds, where the markers can't place
 * them, as on Windows, or for a call that measured while another did, it
 * doesn't check for deoptimizations, and says so. It still checks sizes,
 * which are of the whole run.
 *
 * @param listed The functions that the report lists, by their addresses,
 * as `reportFunctions()` lists them.
 * @param log What describes the deoptimizations of the timed rounds.
 */
export function checkFunctions(
    listed: CollectedFunctions,
    timed: TimedGroup[] | undefined,
    log: FunctionLog,
    options: CheckOptions
): V8Check {
    const failures = [
        ...Array.from(listed.values()).flatMap(report =>
            sizeFailures(report, options)
        ),
        ...(timed == null ? [] : deoptimizationFailures(listed, timed, log))
    ];

    return {
        passed: failures.length === 0,
        deoptimizationsChecked: timed != null,
        maxBytecodeSize: options.maxBytecodeSize ?? null,
        failures
    };
}

function sizeFailures(
    report: V8FunctionReport,
    { limits, maxBytecodeSize, isScript }: CheckOptions
): V8SizeFailure[] {
    const { position, bytecodeSize, topLevel, callers, tiers } = report;
    if (
        position == null ||
        bytecodeSize == null ||
        topLevel ||
        !isScript(position.url)
    ) {
        return [];
    }

    const considered = callers.length > 0;
    const compiled = tiers.some(({ tier }) => tier === 'TURBOFAN_JS');
    const failure = (
        kind: V8SizeFailure['kind'],
        limit: number
    ): V8SizeFailure => ({
        kind,
        function: describedFunction(report),
        limit,
        consideredFor: sameFunctions(callers)
    });

    const failures: V8SizeFailure[] = [];
    if (considered && bytecodeSize > limits.maxInlinedBytecodeSize) {
        failures.push(failure('over budget', limits.maxInlinedBytecodeSize));
    }
    if (
        maxBytecodeSize != null &&
        bytecodeSize > maxBytecodeSize &&
        (considered || compiled)
    ) {
        failures.push(failure('over limit', maxBytecodeSize));
    }

    return failures;
}

/**
 * The deoptimizations in each group's timed rounds of the listed functions,
 * those alike counted together
 */
function deoptimizationFailures(
    listed: CollectedFunctions,
    timed: TimedGroup[],
    log: FunctionLog
): V8DeoptimizationFailure[] {
    const failures = new Counter<Omit<V8DeoptimizationFailure, 'count'>>();

    for (const { name, trace } of timed) {
        for (const traced of trace.deoptimizations) {
            const report = listed.get(traced.function);
            if (report == null) {
                continue;
            }

            const deoptimization = log.deoptimization(traced);
            failures.add(
                {
                    kind: 'deoptimized',
                    group: name,
                    function: describedFunction(report),
                    deoptimization
                },
                JSON.stringify([name, traced.function, deoptimization])
            );
        }
    }

    return failures.counts();
}
