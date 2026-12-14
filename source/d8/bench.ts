// `bench()` of d8, the V8 shell: a benchmark script's run, with the options
// of Node's command line that d8 can carry out. d8 passes a script the
// arguments after `--` on its own command line, as `d8 bench.mjs -- --rounds
// 51`, in a global `arguments`, and prints and writes files with globals of
// its own.
import { groupsOfBuilds, type Comparison } from '#source/core/builds';
import {
    buildsToCompare,
    checkNoBuilds,
    parseOptions,
    printedRunOptions,
    type BenchOptions,
    type CommandOptions
} from '#source/core/command-line';
import { measureGroups } from '#source/core/measure';
import { formatProcessRecord } from '#source/core/processes';
import { runScript, type ScriptHost } from '#source/core/script-run';
import type {
    Build,
    BuildName,
    Group,
    GroupsOfBuild,
    RunResult,
    Runtime
} from '#source/core/types';
import {
    D8_BUILDS,
    D8_FIRST_BUILD,
    D8_PROCESS_RUN,
    type D8ProcessRun
} from './process-run.ts';
import { D8Runtime } from './runtime.ts';
import { D8_TRACED_RUN } from './traced-run.ts';
import { checkNoV8Check } from './v8-check.ts';

// The globals of d8 that `bench()` reads, which aren't in any of
// TypeScript's libraries

/** Prints its arguments to stdout, and a newline */
declare function print(...values: unknown[]): void;

/** Prints its arguments to stderr, and a newline */
declare function printErr(...values: unknown[]): void;

/** Writes its arguments to stdout, without a newline */
declare function write(...values: unknown[]): void;

/**
 * Reads the bytes of a file
 *
 * @throws {Error} If d8 can't read it.
 */
declare function readbuffer(path: string): ArrayBuffer;

/**
 * Writes text to a file as UTF-8, or the bytes of an `ArrayBuffer` as they
 * are
 *
 * @throws {Error} If d8 can't open it, without the path.
 */
declare function writeFile(path: string, data: string | ArrayBuffer): void;

/**
 * The calls of `bench()` in this process so far, which number the calls
 * that a run of benk-d8's `--processes` records
 */
let benchCalls = 0;

/**
 * Runs a benchmark script in d8, as `@snovader/benk`'s `bench()` does in
 * Node: reads its options from the script's arguments, prints a description
 * of the run, measures each group whose name matches the filter and prints
 * its table, and then writes the results as JSON, if the options ask for it.
 * Last, it calls the `after` option, with the `print` that printed the
 * tables.
 *
 * In a run of benk-d8's `--processes`, it records each call's results in a
 * file of benk-d8's, as a run of `--processes` in Node does. In a run after
 * the first, it then prints nothing, writes no JSON, and doesn't call
 * `after`, as in Node.
 *
 * What d8 can't do as Node does:
 *
 * - `--json <path>` writes the file with d8's `writeFile()`. d8 has no
 *   check of a directory, so `bench()` checks the path before it measures
 *   by writing the file: with the bytes that it has, or empty.
 * - `--v8-report` is an error, before it measures, as is `--v8-filter`,
 *   which implies it, and `--processes` of more than 1: d8 can't start the
 *   process that runs the script again. The command `benk-d8` runs a script
 *   in d8 from Node, and carries them out itself.
 * - `--v8-check` is an error too, as is `--v8-max-bytecode`, which implies
 *   it, in `benk-d8` as well: the check needs Node's traced run, which
 *   reads where each variant's `run` starts, and marks the timed rounds.
 * - A run counts bytes only with a runtime that counts them. `D8Runtime`
 *   counts array buffers only where d8 started with the flags that it
 *   describes, and never heap bytes. A run that counts neither records
 *   `heap: false`, with or without `--no-heap`, and its description leaves
 *   the bytes out.
 *
 * @throws {TypeError} If an argument isn't one of the options, or a group is
 * malformed, as `measureGroups()` describes, or in a run of `--processes` of
 * a benk-d8 of an older version of benk, before it measures.
 * @throws {RangeError} If a number is out of its range.
 * @throws {SyntaxError} If a filter isn't a regular expression.
 * @throws {Error} With `--processes` of more than 1, `--v8-report`,
 * `--v8-check` or an option that implies either, or if the JSON's file can't be
 * written, which it checks before it measures, if the runtime's clock reads
 * no time, if a variant throws, with its error as the cause, or if `after`
 * throws, with its error.
 */
export async function bench(
    groups: Iterable<Group>,
    options: BenchOptions = {}
): Promise<RunResult> {
    const command = parseOptions(options.args ?? scriptArguments());
    checkInD8(command);
    checkNoBuilds(command);

    return runBench(groups, command, options, benchCalls++);
}

/**
 * Compares two builds of the code that a script times, as `@snovader/benk`'s
 * `compareBuilds()` does in Node, with the options that d8 can carry out.
 * d8 resolves an import from the module that imports it, which is benk's,
 * so `--base` and `--head` are absolute paths, unless benk-d8 runs the
 * script: it resolves them from its working directory. This run loads base
 * first, unless benk-d8 asks for head, as in its runs of `--processes`.
 *
 * @throws {TypeError} If `--base` or `--head` is missing, or is a relative
 * path without benk-d8, or both name the same path, or the builds' groups
 * don't pair, as `pairBuilds()` describes, or else as `bench()` throws.
 * @throws {Error} If d8 can't load a build's module, or as `bench()`
 * throws.
 */
export async function compareBuilds<M>(
    groupsOf: GroupsOfBuild<M>,
    options: BenchOptions = {}
): Promise<RunResult> {
    const command = parseOptions(options.args ?? scriptArguments());
    checkInD8(command);
    // benk-d8 pairs the runs' calls by the order that they're made in, which
    // making the builds' groups can finish in another order than
    const call = benchCalls++;
    const builds = d8Builds(buildsToCompare(command));
    const first: BuildName =
        shellValue(D8_FIRST_BUILD) === 'head' ? 'head' : 'base';
    // The module is what the function of groups says it is
    const load = (build: BuildName): Promise<M> =>
        import(builds[build].url) as Promise<M>;
    const pairs = await groupsOfBuilds(groupsOf, load, first);

    return runBench(
        pairs.map(({ pair }) => pair),
        command,
        options,
        call,
        { builds, first, pairs }
    );
}

/**
 * Checks for the options that d8 can't carry out
 *
 * @throws {Error} With `--processes` of more than 1, `--v8-report`,
 * `--v8-check` or an option that implies either.
 */
function checkInD8(command: CommandOptions): void {
    const { processes, v8Report, v8Filter } = command;
    if (processes > 1) {
        throw new Error(
            `Expected no --processes ${processes} in d8, which can't start a process: run it with benk-d8, as benk-d8 bench.mjs -- --processes ${processes}`
        );
    }
    checkNoV8Check(command);
    if (v8Report) {
        throw new Error(
            `Expected no --v8-report${v8Filter == null ? '' : ' or --v8-filter'} in d8, which can't run the script again: run it with benk-d8, as benk-d8 bench.mjs -- --v8-report`
        );
    }
}

/**
 * The builds of `--base` and `--head`: by the absolute paths that benk-d8
 * resolved, or else by their own, as the command line named them
 *
 * @throws {TypeError} If a path is relative without benk-d8, or both are
 * the same.
 */
function d8Builds(
    modules: Record<BuildName, string>
): Record<BuildName, Build> {
    const resolved = shellValue(D8_BUILDS) as Build[] | undefined;
    const build = (name: BuildName): Build => {
        const module = modules[name];
        const url =
            resolved?.find(path => path.module === module)?.url ?? module;
        if (!isAbsolute(url)) {
            throw new TypeError(
                `Expected --${name} to be an absolute path in d8, which resolves an import from benk's module, got ${url}: benk-d8 resolves a path from its working directory, as benk-d8 bench.mjs -- --${name} ${url}`
            );
        }

        return { module, url };
    };
    const builds = { base: build('base'), head: build('head') };
    if (builds.base.url === builds.head.url) {
        throw new TypeError(
            `Expected --base and --head to name two builds, but both are ${builds.base.url}`
        );
    }

    return builds;
}

/** Whether a path is absolute, on a Unix or Windows */
function isAbsolute(path: string): boolean {
    return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

/** A global symbol's value, which benk-d8 sets before the script loads */
function shellValue(name: string): unknown {
    return (globalThis as Record<symbol, unknown>)[Symbol.for(name)];
}

/**
 * Runs groups as `bench()` describes, and compares builds as
 * `compareBuilds()` describes, if the groups are of their pairs
 */
function runBench(
    groups: Iterable<Group>,
    command: CommandOptions,
    options: BenchOptions,
    call: number,
    comparison?: Comparison
): Promise<RunResult> {
    const runtime = options.runtime ?? new D8Runtime();

    return runScript(groups, {
        command,
        measure: {
            ...printedRunOptions(command),
            heap: command.heap && countsBytes(runtime)
        },
        options,
        runtime,
        host: d8Host(call),
        comparison
    });
}

/**
 * What d8 does for a call of `bench()`: it prints and writes files with
 * its globals, which it reads only when it's called, as a script may run
 * `bench()` elsewhere with a `print` and a `write` of its own. It can't
 * run the script again. benk-d8 does, and tells each run what it's for
 * with global symbols.
 */
function d8Host(call: number): ScriptHost {
    const processRun = processRunOf(shellValue(D8_PROCESS_RUN));
    const traced = Object.hasOwn(globalThis, Symbol.for(D8_TRACED_RUN));

    return {
        role: traced
            ? 'traced'
            : processRun?.first === false
              ? 'repeat'
              : 'first',
        print: line => {
            print(line);
        },
        printError: line => {
            printErr(line);
        },
        write: text => {
            write(text);
        },
        checkJsonFile: checkFile,
        writeJsonFile: writeResults,
        // d8's traced run has no markers: its report is of the whole run
        measureTraced: (groups, options, runtime) =>
            measureGroups(groups, options, runtime),
        record:
            processRun == null
                ? undefined
                : result => {
                      recordCall(processRun.file, call, result);
                  }
    };
}

/**
 * What benk-d8 tells a run of its `--processes`, or undefined outside one.
 * A benk-d8 of an older version of benk set the symbol to `true`, and only
 * in the runs after the first, which wrote their results through `--json`.
 * Such a run would take itself for the first, call `after`, and record its
 * calls in a file named `undefined`, in d8's working directory.
 *
 * @throws {TypeError} If the symbol's value isn't a `D8ProcessRun`, before
 * the run measures.
 */
function processRunOf(value: unknown): D8ProcessRun | undefined {
    if (value == null) {
        return undefined;
    }

    const { file, first } = value as Partial<D8ProcessRun>;
    if (typeof file !== 'string' || typeof first !== 'boolean') {
        throw new TypeError(
            `Expected benk-d8 of the version of benk that the script was built with, which tells each run of --processes where to record its calls, got ${JSON.stringify(value)}: rebuild the script with the same version of benk as benk-d8`
        );
    }

    return { file, first };
}

/** The lines that this run of benk-d8's `--processes` has recorded */
const recorded: string[] = [];

/**
 * Records a call's results in the file of benk-d8's, with those of the calls
 * before it: d8 can't append to a file, so it writes each of them again
 *
 * @throws {Error} If d8 can't write the file.
 */
function recordCall(file: string, call: number, result: RunResult): void {
    recorded.push(formatProcessRecord(call, result));
    writeFile(file, recorded.join(''));
}

/**
 * The script's arguments, which d8 puts in a global `arguments`. Within a
 * function, `arguments` is the function's own, so this reads the global's.
 */
function scriptArguments(): string[] {
    const shell = globalThis as { arguments?: string[] };

    return shell.arguments ?? [];
}

/** Whether a runtime counts any of the bytes that calls allocate */
function countsBytes(runtime: Runtime): boolean {
    return runtime.heap != null || runtime.arrayBuffers != null;
}

/**
 * Checks that d8 can write the results' file, before the run rather than
 * after it, when a mistyped path would lose the measurements. d8 can't ask
 * whether a directory can be written to, so this writes the file again with
 * the bytes that d8 reads of it, or empty if it reads none, as when it's
 * missing. It reads bytes rather than text: d8's `read()` decodes the file
 * as UTF-8, and takes each byte that isn't UTF-8 for U+FFFD.
 *
 * @throws {Error} If d8 can't write the file.
 */
function checkFile(path: string): void {
    let bytes = new ArrayBuffer(0);
    try {
        bytes = readbuffer(path);
    } catch {
        // A file that d8 can't read is written empty, if it can be written
    }

    writeResults(path, bytes);
}

/**
 * Writes the results' file, with text as UTF-8, or with bytes as they are
 *
 * @throws {Error} If d8 can't, with the path, which d8's error leaves out.
 */
function writeResults(path: string, data: string | ArrayBuffer): void {
    try {
        writeFile(path, data);
    } catch (error) {
        throw new Error(
            `Expected d8 to write the file of --json, got ${path}`,
            { cause: error }
        );
    }
}
