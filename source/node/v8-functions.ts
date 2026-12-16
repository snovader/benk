// What V8 did with each function of a traced run, as the results have it:
// the one model of the report after `v8-trace.ts` has parsed the traces and
// the code log. The traces name a function by its address, which joins its
// compilations, its inlining and its deoptimizations, and which the results
// leave out, as it's another in each process. So a collection keeps its
// functions by address, and the address is in none of them.
import type {
    V8Counted,
    V8Deoptimization,
    V8Function,
    V8FunctionReport,
    V8Inlining,
    V8Position,
    V8Tier
} from '#source/core/types';
import type { SourceMaps } from './source-maps.ts';
import type {
    Compilation,
    Deoptimization,
    FunctionAddress,
    LoggedFunction,
    SourcePosition,
    TurbofanCompilation,
    V8Trace
} from './v8-trace.ts';

/**
 * What V8 did with each function that some traces name, by its address, in
 * the order of each one's first line.
 *
 * A function is described by one object wherever a collection names it: in
 * its own report, and as the other function of each decision of inlining.
 * Functions that V8 names and places alike, as benk's timer loops, are
 * described alike, so the object tells them apart where the address isn't
 * at hand, as `sameFunctions()` does.
 */
export type CollectedFunctions = Map<FunctionAddress, V8FunctionReport>;

/**
 * V8's code log of a traced run, with the source maps of its scripts: what
 * describes the run's functions and deoptimizations as the results have
 * them, with each position in the source that its script's source map
 * names, where it names one. Whatever reports on the run takes its
 * positions from here, and so needs no source maps of its own.
 */
export class FunctionLog {
    readonly #logged: Map<FunctionAddress, LoggedFunction>;
    readonly #sourceMaps: SourceMaps | undefined;

    /**
     * @param sourceMaps The source maps of the scripts, or none if the
     * positions stay V8's.
     */
    constructor(
        logged: Map<FunctionAddress, LoggedFunction>,
        sourceMaps?: SourceMaps
    ) {
        this.#logged = logged;
        this.#sourceMaps = sourceMaps;
    }

    /**
     * The functions of the log as V8 wrote them, by address, with V8's own
     * positions, which tie a traced position to a function
     */
    logged(): Map<FunctionAddress, LoggedFunction> {
        return this.#logged;
    }

    /** The function at an address, as the log has it, or none if it hasn't */
    function(address: FunctionAddress): V8Function | undefined {
        const logged = this.#logged.get(address);

        return logged == null
            ? undefined
            : this.#described(logged, logged.bytecodeSize);
    }

    /** A deoptimization of the traces, without the function that it's of */
    deoptimization({
        tier,
        kind,
        reason,
        positions
    }: Deoptimization): V8Deoptimization {
        return {
            tier,
            kind,
            reason,
            positions: positions.map(position => this.#original(position))
        };
    }

    /**
     * What V8 did with each function that the traces name, whether a report
     * lists it or not
     */
    collect(trace: V8Trace): CollectedFunctions {
        const functions = new FunctionTable(this, tracedSizes(trace));

        for (const compilation of trace.compilations) {
            functions.of(compilation).addTier(compilation);
        }
        for (const deoptimization of trace.deoptimizations) {
            functions
                .of(deoptimization)
                .addDeoptimization(this.deoptimization(deoptimization));
        }
        for (const compilation of trace.turbofan) {
            addDecisions(functions, compilation);
        }

        return functions.reports();
    }

    /**
     * A function that the traces name, with the name that they give it, and
     * the size of bytecode that they print, where the log has neither
     */
    traced(
        { function: address, name }: Pick<Compilation, 'function' | 'name'>,
        tracedSize: number | undefined
    ): V8Function {
        const logged = this.#logged.get(address);

        return logged == null
            ? {
                  name,
                  topLevel: false,
                  position: null,
                  bytecodeSize: tracedSize ?? null
              }
            : this.#described(logged, logged.bytecodeSize ?? tracedSize);
    }

    #described(
        { name, topLevel, position }: LoggedFunction,
        bytecodeSize: number | undefined
    ): V8Function {
        return {
            name,
            topLevel,
            position: this.#original(position),
            bytecodeSize: bytecodeSize ?? null
        };
    }

    #original(position: SourcePosition): V8Position {
        const { url, line, column } =
            this.#sourceMaps?.original(position) ?? position;

        return { url, line, column };
    }
}

/** A function as it's described, without what V8 did with it */
export function describedFunction({
    name,
    topLevel,
    position,
    bytecodeSize
}: V8Function): V8Function {
    return { name, topLevel, position, bytecodeSize };
}

/**
 * The functions of a collection's decisions of inlining, each once, however
 * many decisions name it: those described alike, as two timer loops, stay
 * two, as a collection describes each function by one object
 */
export function sameFunctions(decisions: V8Inlining[]): V8Function[] {
    return Array.from(new Set(decisions.map(decision => decision.function)));
}

/**
 * Counts values that are alike together, in the order of each first: those
 * of the same key, which is the value as JSON unless something else tells
 * values apart, as the address of a function that the value describes
 */
export class Counter<T extends object> {
    readonly #counts = new Map<string, V8Counted<T>>();

    add(value: T, key = JSON.stringify(value), count = 1): void {
        const counted = this.#counts.get(key);
        if (counted == null) {
            this.#counts.set(key, { ...value, count });
        } else {
            counted.count += count;
        }
    }

    counts(): Array<V8Counted<T>> {
        return Array.from(this.#counts.values());
    }
}

/**
 * The sizes of bytecode that Turbofan's candidates have in the traces, for
 * functions that the code log has no size of, as Node's from its snapshot
 */
function tracedSizes(trace: V8Trace): Map<FunctionAddress, number> {
    const sizes = new Map<FunctionAddress, number>();
    for (const { candidates } of trace.turbofan) {
        for (const { function: address, bytecodeSize } of candidates) {
            if (bytecodeSize != null) {
                sizes.set(address, bytecodeSize);
            }
        }
    }

    return sizes;
}

/** Adds a Turbofan compilation's decisions to the functions on both sides */
function addDecisions(
    functions: FunctionTable,
    compilation: TurbofanCompilation
): void {
    const compiled = functions.of(compilation);

    for (const candidate of compilation.candidates) {
        const callee = functions.of(candidate);
        const { inlined } = candidate;
        const reason = candidate.reason ?? null;

        compiled.addCallee(
            { function: callee.described(), inlined, reason },
            candidate.function
        );
        callee.addCaller(
            { function: compiled.described(), inlined, reason },
            compilation.function
        );
    }
}

/** The functions that the traces name, by address, as they're collected */
class FunctionTable {
    readonly #log: FunctionLog;
    readonly #tracedSizes: Map<FunctionAddress, number>;
    readonly #functions = new Map<FunctionAddress, FunctionBuilder>();

    constructor(log: FunctionLog, tracedSizes: Map<FunctionAddress, number>) {
        this.#log = log;
        this.#tracedSizes = tracedSizes;
    }

    /** The function at the address of something that the traces name */
    of(traced: Pick<Compilation, 'function' | 'name'>): FunctionBuilder {
        let fn = this.#functions.get(traced.function);
        if (fn == null) {
            const size = this.#tracedSizes.get(traced.function);
            fn = new FunctionBuilder(this.#log.traced(traced, size));
            this.#functions.set(traced.function, fn);
        }

        return fn;
    }

    reports(): CollectedFunctions {
        return new Map(
            Array.from(this.#functions, ([address, fn]) => [
                address,
                fn.build()
            ])
        );
    }
}

/** What V8 did with a function, as the traces tell it */
class FunctionBuilder {
    readonly #described: V8Function;
    readonly #tiers = new Counter<V8Tier>();
    readonly #deoptimizations = new Counter<V8Deoptimization>();
    readonly #callees = new Counter<V8Inlining>();
    readonly #callers = new Counter<V8Inlining>();

    constructor(described: V8Function) {
        this.#described = described;
    }

    described(): V8Function {
        return this.#described;
    }

    addTier({ tier, osr }: Compilation): void {
        this.#tiers.add({ tier, osr });
    }

    addDeoptimization(deoptimization: V8Deoptimization): void {
        this.#deoptimizations.add(deoptimization);
    }

    /** A decision of a function that this one calls, at an address */
    addCallee(decision: V8Inlining, callee: FunctionAddress): void {
        this.#callees.add(decision, decisionKey(decision, callee));
    }

    /** A decision of this function, by the function compiled, at an address */
    addCaller(decision: V8Inlining, caller: FunctionAddress): void {
        this.#callers.add(decision, decisionKey(decision, caller));
    }

    build(): V8FunctionReport {
        return {
            ...this.#described,
            tiers: this.#tiers.counts(),
            deoptimizations: this.#deoptimizations.counts(),
            callees: this.#callees.counts(),
            callers: this.#callers.counts()
        };
    }
}

/** Tells decisions apart by the other function's address, not its description */
function decisionKey(
    { inlined, reason }: V8Inlining,
    other: FunctionAddress
): string {
    return JSON.stringify([other, inlined, reason]);
}
