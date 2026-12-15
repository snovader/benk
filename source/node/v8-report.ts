// The report of `--v8-report`: which of a traced run's functions it lists,
// and its lines. `v8-functions.ts` collects what V8 did with each function,
// as the results have it, and this lists those of the script's own modules,
// leaving out Node's functions and benk's, unless they deoptimized in the
// script's code. It formats every line from the results, so that what the
// report prints is what the JSON has.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBytes } from '#source/core/report';
import type {
    GroupResult,
    InliningLimits,
    V8Check,
    V8Counted,
    V8Deoptimization,
    V8Failure,
    V8Function,
    V8FunctionReport,
    V8Inlining,
    V8Position,
    V8Tier,
    V8VariantDeoptimization,
    VariantResult
} from '#source/core/types';
import type { SourceMaps } from './source-maps.ts';
import type { Unplaced } from './traced-markers.ts';
import type { CollectedFunctions } from './v8-functions.ts';
import type {
    Compilation,
    FunctionAddress,
    LoggedFunction,
    V8Trace
} from './v8-trace.ts';

/** Which functions the report lists, and where it places them */
export interface ReportOptions {
    /**
     * The URL of the directory of benk's own modules, which ends in `/`,
     * whose functions the report leaves out
     */
    benkDirectory: string;
    /**
     * Selects the functions that the report lists by their names, as it
     * writes them, or none if it lists all of them
     */
    filter?: RegExp;
}

/** How the report writes positions */
export interface FormatOptions {
    /** The path of the script that the report is of */
    script: string;
    /** The directory that the report's paths are relative to */
    directory: string;
    /** The filter that selected the functions, which the heading names */
    filter?: RegExp;
    /**
     * The source maps that placed the positions. The heading names each
     * script of a position whose source map couldn't be read.
     */
    sourceMaps?: SourceMaps;
    /**
     * The engine of the traced run, which the heading names, as `d8
     * 15.8.62.9`, or none for a run in the Node that reports it
     */
    engine?: string;
}

const TIER_NAMES: Record<string, string> = {
    MAGLEV: 'Maglev',
    TURBOFAN_JS: 'Turbofan'
};

/**
 * The functions that the report lists, of those collected from a run's
 * traces, by their addresses, in the report's order: those of the script's
 * own modules that V8 compiled, deoptimized or considered inlining, and
 * those of others, as benk's timer loops, that deoptimized at a position in
 * the script's code. The script's come first, each by its position. A
 * function that the code log doesn't have, whose script can't be told,
 * isn't listed, but named where it's inlined. With a filter, it lists only
 * those whose names match it.
 *
 * It tells the script's modules from others by the functions' positions,
 * which are in the sources that the scripts' source maps name, where they
 * name one.
 */
export function reportFunctions(
    collected: CollectedFunctions,
    { benkDirectory, filter }: ReportOptions
): CollectedFunctions {
    const isScript = (url: string): boolean => isScriptUrl(url, benkDirectory);

    const reported = Array.from(collected).filter(
        (entry): entry is [FunctionAddress, PlacedReport] =>
            isReported(entry[1], isScript, filter)
    );
    return new Map(
        reported.sort(([, a], [, b]) => comparePlaces(a, b, isScript))
    );
}

/**
 * The scripts that the report can place a function or a deoptimization in,
 * by the URLs that V8 names them by: those of the functions that the traces
 * name, as the code log has them, and of the deoptimizations' positions.
 * Their source maps are those that the report needs.
 */
export function tracedScripts(
    trace: V8Trace,
    logged: Map<FunctionAddress, LoggedFunction>
): Set<string> {
    const scripts = new Set<string>();
    const add = (traced: Pick<Compilation, 'function'>): void => {
        const url = logged.get(traced.function)?.position.url;
        if (url != null) {
            scripts.add(url);
        }
    };

    trace.compilations.forEach(add);
    for (const deoptimization of trace.deoptimizations) {
        add(deoptimization);
        for (const { url } of deoptimization.positions) {
            scripts.add(url);
        }
    }
    for (const compilation of trace.turbofan) {
        add(compilation);
        compilation.candidates.forEach(add);
    }

    return scripts;
}

/**
 * The lines of the report: a heading, and then each function's name,
 * position and size of bytecode, with a line for each of its tiers'
 * compilations, its Turbofan inlining, and its deoptimizations. The
 * heading names the engine of a run in d8, the filter, and each script of
 * a position of the report whose source map couldn't be read, whose
 * positions are its own.
 */
export function formatV8Report(
    reports: V8FunctionReport[],
    { script, directory, filter, sourceMaps, engine }: FormatOptions
): string[] {
    const where = engine == null ? '' : ` in ${engine}`;
    const heading = [
        '',
        `V8 report of ${relative(directory, script)}, from a run of it${where} with V8's traces, whose times aren't reported.`,
        "Per function of the script, and per function that deoptimized in the script's code: the tiers that V8 compiled it to, what Turbofan inlined into it and where it inlined it, with sizes of bytecode, and its deoptimizations.",
        ...(filter == null
            ? []
            : [`Only the functions whose names match ${filter.source}.`]),
        ...unmappedNotes(reports, sourceMaps, directory)
    ];
    if (reports.length === 0) {
        const matching =
            filter == null ? '' : ` whose name matches ${filter.source}`;
        return [
            ...heading,
            `  No function of the script${matching} was optimized.`
        ];
    }

    return [
        ...heading,
        ...reports.flatMap(report => formatFunction(report, directory))
    ];
}

/**
 * The lines of each group's variants, from the V8 fields of the results:
 * where V8 placed each variant's `run`, the tiers that it compiled the run
 * to on its own, the timer loops that the traces tie to the run, what
 * Turbofan inlined into them, and the deoptimizations of both
 */
export function formatVariants(
    groups: GroupResult[],
    { directory, isScript }: VariantFormat
): string[] {
    return [
        '',
        "By variant, of the tables: where V8 placed its run, the tiers that V8 compiled the run to on its own, and its timer loops that the traces tie to the run, with their tiers, what Turbofan inlined into them of the script's functions, and the deoptimizations of both.",
        ...groups.flatMap(group => [
            group.name,
            ...group.variants.flatMap(variant =>
                formatVariant(variant, group.name, { directory, isScript })
            )
        ])
    ];
}

/** How the lines of each variant write its functions */
export interface VariantFormat {
    /** The directory that the paths are relative to */
    directory: string;
    /**
     * Whether a script is the benchmark's, of whose functions the lines
     * write Turbofan's decisions. Node's, such as those of
     * `performance.now()`, which each timer loop calls, are left out.
     */
    isScript: (url: string) => boolean;
}

function formatVariant(
    { name, v8 }: VariantResult,
    group: string,
    { directory, isScript }: VariantFormat
): string[] {
    if (v8 == null) {
        return [`  ${name}: not in the traced run`];
    }

    const run =
        v8.run == null
            ? 'a run without a position, as a builtin'
            : `${formatName(v8.run, directory)}${formatSize(v8.run.bytecodeSize)}`;
    const shared = v8.sharedWith.map(other =>
        other.group === group
            ? other.variant
            : `${other.variant} of ${other.group}`
    );
    const loops =
        v8.loops === 0
            ? 'no timer loop that the traces tie to its run'
            : [
                  `${v8.loops} timer loop${v8.loops === 1 ? '' : 's'}`,
                  ...(shared.length > 0
                      ? [`also of ${shared.join(', ')}`]
                      : []),
                  ...formatTiers(v8.loopTiers)
              ].join(', ');
    const details = [
        loops,
        ...v8.inlining
            .filter(({ function: callee }) =>
                isScript(callee.position?.url ?? '')
            )
            .map(
                decision =>
                    `${formatCallee(decision, directory)}${formatCount(decision.count)}`
            ),
        ...v8.deoptimizations.map(
            deoptimization =>
                `${deoptimization.code} ${formatDeoptimization(deoptimization, directory)}${formatCount(deoptimization.count)}${formatTimed(deoptimization)}`
        )
    ];

    return [
        `  ${[`${name}: ${run}`, ...formatTiers(v8.runTiers)].join(', ')}`,
        ...details.map(detail => `    ${detail}`)
    ];
}

/** The size of a function's bytecode, after its name */
function formatSize(bytecodeSize: number | null): string {
    return bytecodeSize == null
        ? ''
        : `, ${formatBytes(bytecodeSize)} of bytecode`;
}

/** The tiers that V8 compiled a function to, or nothing if none */
function formatTiers(tiers: Array<V8Counted<V8Tier>>): string[] {
    return tiers.length === 0
        ? []
        : [
              `compiled to ${tiers.map(tier => `${formatTier(tier)}${formatCount(tier.count)}`).join(', ')}`
          ];
}

/**
 * How many of a variant's deoptimizations were in its timed rounds, or
 * nothing if none were, or the traces can't say
 */
function formatTimed({ count, timed }: V8VariantDeoptimization): string {
    if (timed == null || timed === 0) {
        return '';
    }

    return timed === count
        ? ', in the timed rounds'
        : `, ${timed} in the timed rounds`;
}

/** The line of Turbofan's limits, as V8's flags set them */
export function formatLimits(limits: InliningLimits | null): string {
    if (limits == null) {
        return "Turbofan's limits: node --v8-options didn't print them.";
    }

    const {
        maxInlinedBytecodeSize,
        maxInlinedBytecodeSizeCumulative,
        maxInlinedBytecodeSizeSmall
    } = limits;
    return `Turbofan's limits, from V8's flags: ${formatBytes(maxInlinedBytecodeSize)} of bytecode for a function that it inlines, ${formatBytes(maxInlinedBytecodeSizeCumulative)} for the functions that one compilation inlines, in all, and ${formatBytes(maxInlinedBytecodeSizeSmall)} for a small function, which it inlines beyond that.`;
}

/**
 * Why the check didn't check for deoptimizations: why the markers don't
 * place the call's traces, or `unmarked` where the traced run has none of
 * the call
 */
export type Unchecked = Unplaced | 'unmarked';

/** What the check's line says of each reason it didn't check for deoptimizations */
const UNCHECKED: Record<Unchecked, string> = {
    buffered:
        "V8's traces reached stdout in chunks of the C runtime's buffer, as Node buffers it on Windows, so the timed rounds can't be placed among them",
    overlapped:
        "this call of bench() measured while another call of it did, and V8's traces don't say which call a deoptimization was in, so the timed rounds can't be placed among them",
    unmarked:
        "the traced run has no markers of this call of bench(), so the timed rounds can't be placed among V8's traces"
};

/**
 * The lines of the check: whether it passed, and each failure, and that it
 * didn't check for deoptimizations, and why, where it didn't
 *
 * @param unchecked Why it didn't check for deoptimizations, or null where
 * it did, as `check.deoptimizationsChecked` says. The caller takes both
 * from whether it has the timed rounds' traces.
 */
export function formatCheck(
    check: V8Check,
    directory: string,
    unchecked: Unchecked | null
): string[] {
    const notChecked =
        unchecked == null
            ? []
            : [`  Deoptimizations weren't checked: ${UNCHECKED[unchecked]}.`];
    if (check.passed) {
        const user =
            check.maxBytecodeSize == null
                ? ''
                : ` or ${formatBytes(check.maxBytecodeSize)}`;
        const deoptimized = check.deoptimizationsChecked
            ? ', and none deoptimized in the timed rounds'
            : '';
        return [
            '',
            `V8 check passed: no hot function of the report is over Turbofan's limit${user}${deoptimized}.`,
            ...notChecked
        ];
    }

    return [
        '',
        'V8 check failed:',
        ...countedLines(
            check.failures.map(failure => ({
                text: formatFailure(failure, directory),
                count: failure.kind === 'deoptimized' ? failure.count : 1
            }))
        ),
        ...notChecked
    ];
}

/** A failure of the check, without its count */
function formatFailure(failure: V8Failure, directory: string): string {
    const name = formatName(failure.function, directory);
    if (failure.kind === 'deoptimized') {
        return `${name} ${formatDeoptimization(failure.deoptimization, directory)}, in the timed rounds of ${failure.group}`;
    }

    const size = formatSize(failure.function.bytecodeSize);
    const limit =
        failure.kind === 'over budget'
            ? `over Turbofan's ${formatBytes(failure.limit)}`
            : `over the limit of ${formatBytes(failure.limit)}`;
    const hot =
        failure.consideredFor.length === 0
            ? 'and compiled by Turbofan'
            : `and considered for inlining into ${failure.consideredFor.map(fn => formatName(fn, directory)).join(', ')}`;

    return `${name}${size}, ${limit}, ${hot}`;
}

/**
 * A line for each script of a position of the report whose source map
 * couldn't be read, which says why, and that its positions are its own
 */
function unmappedNotes(
    reports: V8FunctionReport[],
    sourceMaps: SourceMaps | undefined,
    directory: string
): string[] {
    if (sourceMaps == null || sourceMaps.unread().size === 0) {
        return [];
    }

    const placed = placedScripts(reports);
    return Array.from(sourceMaps.unread())
        .filter(([script]) => placed.has(script))
        .map(
            ([script, reason]) =>
                `Positions in ${formatPlace(script, directory)} are its own: ${reason}.`
        );
}

/** The scripts of the positions that the report writes */
function placedScripts(reports: V8FunctionReport[]): Set<string> {
    const scripts = new Set<string>();
    const add = (position: V8Position | null): void => {
        if (position != null) {
            scripts.add(position.url);
        }
    };

    for (const report of reports) {
        add(report.position);
        for (const decision of [...report.callees, ...report.callers]) {
            add(decision.function.position);
        }
        for (const { positions } of report.deoptimizations) {
            positions.forEach(add);
        }
    }

    return scripts;
}

/** The lines of a function of the report */
function formatFunction(report: V8FunctionReport, directory: string): string[] {
    const details = [
        ...report.callees.map(decision => ({
            text: formatCallee(decision, directory),
            count: decision.count
        })),
        ...report.callers.map(decision => ({
            text: formatCaller(decision, directory),
            count: decision.count
        })),
        ...report.deoptimizations.map(deoptimization => ({
            text: formatDeoptimization(deoptimization, directory),
            count: deoptimization.count
        }))
    ];

    return [
        `${formatName(report, directory)}${formatSize(report.bytecodeSize)}`,
        ...formatTiers(report.tiers).map(tiers => `  ${tiers}`),
        ...countedLines(details)
    ];
}

/**
 * A line for each text, once, with the sum of its counts: functions that the
 * report names alike, as benk's timer loops, are counted together
 */
function countedLines(
    details: Array<{ text: string; count: number }>
): string[] {
    const counts = new Map<string, number>();
    for (const { text, count } of details) {
        counts.set(text, (counts.get(text) ?? 0) + count);
    }

    return Array.from(
        counts,
        ([text, count]) => `  ${text}${formatCount(count)}`
    );
}

/** Turbofan's decision whether to inline a function into the one compiled */
function formatCallee(
    { function: callee, inlined, reason }: V8Inlining,
    directory: string
): string {
    const size =
        callee.bytecodeSize == null
            ? ''
            : ` (${formatBytes(callee.bytecodeSize)})`;
    const verb = inlined ? 'inlines' : "doesn't inline";

    return `${verb} ${formatName(callee, directory)}${size}${formatReason(reason)}`;
}

/** Turbofan's decision whether to inline the function into another */
function formatCaller(
    { function: caller, inlined, reason }: V8Inlining,
    directory: string
): string {
    const verb = inlined ? 'inlined into' : 'not inlined into';

    return `${verb} ${formatName(caller, directory)}${formatReason(reason)}`;
}

function formatDeoptimization(
    { tier, kind, reason, positions }: V8Deoptimization,
    directory: string
): string {
    const code = `${formatTier({ tier, osr: false })}'s code`;
    const cause = `${reason} (${kind.replace(/^deopt-/, '')})`;
    const at = positions
        .map(position => formatPosition(position, directory))
        .join(', inlined at ');

    return `deoptimized in ${code}: ${cause}${at === '' ? '' : `, at ${at}`}`;
}

/** A function's name, and its position if the code log has it */
function formatName(fn: V8Function, directory: string): string {
    const name = displayName(fn);

    return fn.position == null
        ? name
        : `${name} ${formatPosition(fn.position, directory)}`;
}

/** A function's name as the report writes it, which its filter matches */
function displayName({
    name,
    topLevel
}: Pick<V8Function, 'name' | 'topLevel'>): string {
    return topLevel ? '(top level)' : name || '(anonymous)';
}

/** A position, with its script as `formatPlace()` writes it */
function formatPosition(
    { url, line, column }: V8Position,
    directory: string
): string {
    return `${formatPlace(url, directory)}:${line}:${column}`;
}

/**
 * A script, by a file's path relative to the directory, and `<anonymous>`
 * for a script compiled from a string, as V8's stack traces write it
 */
function formatPlace(url: string, directory: string): string {
    return url.startsWith('file:')
        ? relative(directory, fileURLToPath(url))
        : url || '<anonymous>';
}

function formatTier({ tier, osr }: V8Tier): string {
    return `${TIER_NAMES[tier] ?? tier}${osr ? ' (OSR)' : ''}`;
}

function formatReason(reason: string | null): string {
    return reason == null ? '' : `: ${reason}`;
}

function formatCount(count: number): string {
    return count > 1 ? ` ×${count}` : '';
}

/**
 * Whether a script is the benchmark's, or a module that it imports, rather
 * than Node's own, benk's, or code compiled from a string
 */
export function isScriptUrl(url: string, benkDirectory: string): boolean {
    return (
        url !== '' && !url.startsWith('node:') && !url.startsWith(benkDirectory)
    );
}

/**
 * Whether the report lists a function: one of the script's, or one that
 * deoptimized at a position in the script's code, whose name matches the
 * filter, if there's one
 */
function isReported(
    report: V8FunctionReport,
    isScript: (url: string) => boolean,
    filter: RegExp | undefined
): report is PlacedReport {
    if (
        report.position == null ||
        (filter != null && !filter.test(displayName(report)))
    ) {
        return false;
    }

    return (
        isScript(report.position.url) ||
        report.deoptimizations.some(({ positions }) =>
            positions.some(at => isScript(at.url))
        )
    );
}

/** The report of a function whose position the code log has */
type PlacedReport = V8FunctionReport & { position: V8Position };

/** Orders the script's functions first, then others, each by position */
function comparePlaces(
    { position: first }: PlacedReport,
    { position: second }: PlacedReport,
    isScript: (url: string) => boolean
): number {
    return (
        Number(!isScript(first.url)) - Number(!isScript(second.url)) ||
        first.url.localeCompare(second.url) ||
        first.line - second.line ||
        first.column - second.column
    );
}
