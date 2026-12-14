// V8's report as the results have it: what V8 did with each variant's code,
// tied to the variant by its `run`, and the report's functions, as plain
// data that `JSON.stringify` writes as they are.
//
// The traced run is another process, which runs the same script with the
// same arguments, and so measures the same groups, with the same variants,
// in the same order. It says where each variant's `run` starts, which ties
// the function at that position in V8's log to the variant. A timer loop,
// which `new Function` compiles without a name or a script, is tied to it
// when one of the loop's Turbofan compilations considered inlining that
// `run`, or when one of its deoptimizations was in it. The traces tie
// nothing else to a loop: Maglev's inlining isn't parsed.
import type {
    GroupResult,
    V8Counted,
    V8Function,
    V8FunctionReport,
    V8VariantDeoptimization,
    VariantV8
} from '#source/core/types';
import type { TracedBench, TracedVariant } from './traced-markers.ts';
import {
    describedFunction,
    Counter,
    type CollectedFunctions,
    type FunctionLog
} from './v8-functions.ts';
import type {
    FunctionAddress,
    LoggedFunction,
    SourcePosition,
    V8Trace
} from './v8-trace.ts';

/** Where a variant measured in a group of the results was in the traced run */
interface PairedVariant {
    /** The group's index in the results and in the traced run */
    group: number;
    groupName: string;
    traced: TracedVariant;
}

/**
 * What V8 did with each variant's code, by each group and variant of the
 * results, of the `bench()` call of the traced run that measured them. A
 * group of the traced run pairs with the results' group of the same index,
 * if it has the same name, and a variant with its variant of the same name.
 * A variant without a pair has null. The log describes the run's functions.
 */
export function variantsV8(
    groups: GroupResult[],
    bench: TracedBench,
    log: FunctionLog
): Array<Array<VariantV8 | null>> {
    const paired = pairVariants(groups, bench);
    const attribution = new Attribution(
        paired.flat().filter(variant => variant != null),
        bench,
        log
    );

    return paired.map(variants =>
        variants.map(variant =>
            variant == null ? null : attribution.variant(variant)
        )
    );
}

function pairVariants(
    groups: GroupResult[],
    bench: TracedBench
): Array<Array<PairedVariant | null>> {
    return groups.map((group, i) => {
        const traced = bench.groups?.[i];

        return group.variants.map(({ name }) => {
            const variant = traced?.variants.find(v => v.name === name);
            return traced?.name === group.name && variant != null
                ? { group: i, groupName: group.name, traced: variant }
                : null;
        });
    });
}

/** What the traces tie to the variants of a `bench()` call */
class Attribution {
    readonly #variants: PairedVariant[];
    readonly #bench: TracedBench;
    readonly #log: FunctionLog;
    /** What V8 did with each function in the `bench()` call */
    readonly #functions: CollectedFunctions;
    /** The functions at each `run`'s position, as the log has them */
    readonly #runs: Map<string, FunctionAddress[]>;
    /** The timer loops tied to each `run`, by its position */
    readonly #loops: Map<string, Set<FunctionAddress>>;

    constructor(
        variants: PairedVariant[],
        bench: TracedBench,
        log: FunctionLog
    ) {
        this.#variants = variants;
        this.#bench = bench;
        this.#log = log;
        this.#functions = log.collect(bench.trace);

        // By V8's own positions, as the traced run read each `run`'s
        const runs = runPositions(variants);
        this.#runs = functionsAt(runs, log.logged());
        this.#loops = new LoopTable(this.#runs, runs, log.logged()).loops(
            bench.trace
        );
    }

    /** What V8 did with a variant's `run`, and with its loops */
    variant({ group, traced }: PairedVariant): VariantV8 {
        const key = traced.run == null ? undefined : positionKey(traced.run);
        const runs = key == null ? [] : (this.#runs.get(key) ?? []);
        const loops = Array.from(
            key == null ? [] : (this.#loops.get(key) ?? [])
        );
        const runReports = this.#reports(runs);
        const loopReports = this.#reports(loops);

        return {
            run: this.#runFunction(runs),
            runTiers: merged(runReports.flatMap(report => report.tiers)),
            loops: loops.length,
            loopTiers: merged(loopReports.flatMap(report => report.tiers)),
            inlining: merged(loopReports.flatMap(report => report.callees)),
            deoptimizations: this.#deoptimizations(
                new Set(runs),
                new Set(loops),
                group
            ),
            sharedWith: this.#sharing(key, traced)
        };
    }

    #reports(addresses: FunctionAddress[]): V8FunctionReport[] {
        return addresses
            .map(address => this.#functions.get(address))
            .filter(report => report != null);
    }

    /**
     * The function of a `run`, as the traces name it, or as the log does,
     * if the traces don't, as for a `run` that V8 didn't optimize
     */
    #runFunction(runs: FunctionAddress[]): V8Function | null {
        const [first] = runs;
        if (first == null) {
            return null;
        }

        const report = this.#functions.get(first);
        if (report != null) {
            return describedFunction(report);
        }

        // The log has each function at a `run`'s position
        return this.#log.function(first) as V8Function;
    }

    /**
     * The deoptimizations of a variant's `run` and loops, those alike
     * counted together, with how many were in its group's timed rounds
     */
    #deoptimizations(
        runs: Set<FunctionAddress>,
        loops: Set<FunctionAddress>,
        group: number
    ): V8VariantDeoptimization[] {
        // Parts of the call's traces, of the same deoptimizations, where the
        // traces place the timed rounds
        const timed =
            this.#bench.timed == null
                ? undefined
                : new Set(this.#bench.timed[group]?.deoptimizations);
        const counts = new Map<string, V8VariantDeoptimization>();

        for (const deoptimization of this.#bench.trace.deoptimizations) {
            const code = codeOf(deoptimization.function, runs, loops);
            if (code == null) {
                continue;
            }

            const plain = { code, ...this.#log.deoptimization(deoptimization) };
            const key = JSON.stringify(plain);
            const known = counts.get(key);
            counts.set(key, {
                ...plain,
                count: (known?.count ?? 0) + 1,
                timed:
                    timed == null
                        ? null
                        : (known?.timed ?? 0) +
                          Number(timed.has(deoptimization))
            });
        }

        return Array.from(counts.values());
    }

    /** The other variants whose `run` is at the same position */
    #sharing(
        key: string | undefined,
        traced: TracedVariant
    ): Array<{ group: string; variant: string }> {
        if (key == null) {
            return [];
        }

        return this.#variants
            .filter(
                other =>
                    other.traced !== traced &&
                    other.traced.run != null &&
                    positionKey(other.traced.run) === key
            )
            .map(other => ({
                group: other.groupName,
                variant: other.traced.name
            }));
    }
}

/** Whose code a function's is: a variant's `run`'s, a loop's, or neither */
function codeOf(
    address: FunctionAddress,
    runs: Set<FunctionAddress>,
    loops: Set<FunctionAddress>
): 'run' | 'loop' | undefined {
    if (runs.has(address)) {
        return 'run';
    }

    return loops.has(address) ? 'loop' : undefined;
}

/**
 * The timer loops of a `bench()` call that its traces tie to each `run`:
 * functions compiled from a string, as `new Function` compiles them
 */
class LoopTable {
    readonly #positions: Map<string, RunPosition[]>;
    readonly #logged: Map<FunctionAddress, LoggedFunction>;
    /** The position of each function at a `run`'s, by its address */
    readonly #runOf: Map<FunctionAddress, string>;

    constructor(
        runs: Map<string, FunctionAddress[]>,
        positions: RunPosition[],
        logged: Map<FunctionAddress, LoggedFunction>
    ) {
        this.#positions = Map.groupBy(
            positions,
            ({ position }) => position.url
        );
        this.#logged = logged;
        this.#runOf = new Map(
            Array.from(runs).flatMap(([key, addresses]) =>
                addresses.map(address => [address, key] as const)
            )
        );
    }

    loops(trace: V8Trace): Map<string, Set<FunctionAddress>> {
        const loops = new Map<string, Set<FunctionAddress>>();
        const tie = (key: string | undefined, loop: FunctionAddress): void => {
            if (key != null) {
                const tied = loops.get(key) ?? new Set();
                loops.set(key, tied.add(loop));
            }
        };

        for (const { function: loop, candidates } of trace.turbofan) {
            if (this.#isLoop(loop)) {
                for (const candidate of candidates) {
                    tie(this.#runOf.get(candidate.function), loop);
                }
            }
        }
        for (const { function: loop, positions } of trace.deoptimizations) {
            // The position before the loop's own is in the function that
            // the loop inlined at its call, which is a `run`
            if (this.#isLoop(loop) && positions.length >= 2) {
                tie(this.#enclosing(positions[positions.length - 2]), loop);
            }
        }

        return loops;
    }

    /** Whether a function was compiled from a string, as a timer loop is */
    #isLoop(address: FunctionAddress): boolean {
        return this.#logged.get(address)?.position.url === '';
    }

    /**
     * The `run` that a position is in: of those in its script, the one that
     * starts last before it. A `run` that another variant's `run` encloses
     * would take positions of the other.
     */
    #enclosing(at: SourcePosition): string | undefined {
        let enclosing: RunPosition | undefined;
        for (const run of this.#positions.get(at.url) ?? []) {
            const { line, column } = run.position;
            const before =
                line < at.line || (line === at.line && column <= at.column);
            if (before && (enclosing == null || isAfter(run, enclosing))) {
                enclosing = run;
            }
        }

        return enclosing?.key;
    }
}

/** A `run`'s position, and its key */
interface RunPosition {
    key: string;
    position: SourcePosition;
}

function runPositions(variants: PairedVariant[]): RunPosition[] {
    const positions = new Map<string, RunPosition>();
    for (const { traced } of variants) {
        if (traced.run != null) {
            const key = positionKey(traced.run);
            positions.set(key, { key, position: traced.run });
        }
    }

    return Array.from(positions.values());
}

/** The functions that the log has at each `run`'s position, by its key */
function functionsAt(
    runs: RunPosition[],
    logged: Map<FunctionAddress, LoggedFunction>
): Map<string, FunctionAddress[]> {
    const keys = new Set(runs.map(run => run.key));
    const functions = new Map<string, FunctionAddress[]>();

    for (const { function: address, position } of logged.values()) {
        const key = positionKey(position);
        if (keys.has(key)) {
            functions.set(key, [...(functions.get(key) ?? []), address]);
        }
    }

    return functions;
}

function isAfter(run: RunPosition, other: RunPosition): boolean {
    const { line, column } = run.position;

    return (
        line > other.position.line ||
        (line === other.position.line && column > other.position.column)
    );
}

function positionKey({ url, line, column }: SourcePosition): string {
    return `${url}\n${line}:${column}`;
}

/** Counted values of several functions, those that are alike counted together */
function merged<T extends object>(
    counted: Array<V8Counted<T>>
): Array<V8Counted<T>> {
    const counter = new Counter<Omit<V8Counted<T>, 'count'>>();
    for (const { count, ...value } of counted) {
        counter.add(value, JSON.stringify(value), count);
    }

    // What's left of a counted value without its count is the value
    return counter.counts() as Array<V8Counted<T>>;
}
