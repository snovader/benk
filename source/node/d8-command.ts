// benk-d8, the package's command, which runs a benchmark script in d8, the
// V8 shell, from Node. It takes d8's command line, and runs the script in d8
// as d8 would, where `@snovader/benk/d8`'s `bench()` measures. d8 can't start a
// process, so that `bench()` can't run the script again for `--processes`
// or `--v8-report`: benk-d8 does, in d8, and prints the ratios across
// processes, and V8's report, as Node's `bench()` does. `source/benk-d8.ts`
// runs it with the process's arguments.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstBuildIn, withBuilds } from '#source/core/builds';
import {
    buildsToCompare,
    parseOptions,
    withoutOptions,
    type CommandOptions
} from '#source/core/command-line';
import { withProcesses } from '#source/core/processes';
import { formatBuilds, formatProcesses } from '#source/core/report';
import {
    RESULT_SCHEMA,
    type Processes,
    type RunResult
} from '#source/core/types';
import {
    D8_BUILDS,
    D8_FIRST_BUILD,
    D8_PROCESS_RUN,
    type D8ProcessRun
} from '#source/d8/process-run';
import { checkNoV8Check } from '#source/d8/v8-check';
import { resolveBuilds } from './builds.ts';
import { inTemporaryDirectory } from './child-run.ts';
import { checkDirectory, writeJson } from './json-results.ts';
import { readRecorded } from './process-runs.ts';
import { runProcess } from './run-process.ts';
import { reportTracedRun, runTracedInD8, type D8Run } from './traced-run.ts';
import { parseLoggedVersion } from './v8-trace.ts';

/** benk-d8's own option, which names d8's binary, as `--d8=/opt/v8/d8` */
export const D8_OPTION = '--d8=';

/** The binary that runs the script without `--d8`, from the PATH */
const DEFAULT_D8 = 'd8';

/** The options that benk-d8 carries out, which d8 gets none of */
const WRAPPER_OPTIONS = ['v8-report', 'v8-filter', 'processes'];

/**
 * The options that a run of `--processes` gets none of: those of the
 * report, `--processes`, which d8 can't carry out, and `--json`, which
 * benk-d8 writes, with each run's results
 */
const PROCESS_RUN_OPTIONS = [...WRAPPER_OPTIONS, 'json'];

/**
 * The options that the traced run gets none of: those of a run of
 * `--processes`, as the results are of the first run, or of the runs of
 * `--processes`
 */
const TRACED_RUN_OPTIONS = PROCESS_RUN_OPTIONS;

/**
 * Where a run of d8 writes to stdout: where benk-d8 does, to its stderr, or
 * to benk-d8, which keeps its end, as `runProcess()`'s `'tail'` does
 */
type D8Stdout = 'inherit' | 'stderr' | 'tail';

/** How a run of d8 ended */
interface D8End {
    /** Its exit code, or 1 if a signal ended it */
    exit: number;
    /** The end of what it wrote to stdout, if that's kept, or else '' */
    stdout: string;
}

/**
 * Runs a benchmark script in d8, from benk-d8's command line, as
 * `benk-d8 [--d8=<path>] [d8's flags] <script> [-- <script's options>]`,
 * and returns the code that benk-d8 exits with:
 *
 * 1. It reads the script's options, as `bench()` does, before d8 runs.
 * 2. It runs d8 on the script, with d8's flags, and the script's options
 *    after `--`, except for the options handled by benk-d8. d8 writes to this
 *    process's stdout and stderr. A run that fails ends benk-d8, with d8's
 *    code.
 * 3. With `--processes <n>` of more than 1, it runs d8 on the script n
 *    times, as `runInD8Processes()` does, and prints each variant's ratio
 *    in each run after the first run's tables. A later run's stdout shows
 *    only if it fails, and only its end, on stderr.
 * 4. With `--v8-report` or `--v8-filter`, it runs the script again in d8,
 *    with V8's trace flags and without `--json` and `--processes`, as
 *    `runTracedInD8()` does, and prints V8's report, where the tables
 *    went: to stdout, or to stderr for `--json -`.
 *
 * @throws {TypeError} If the command line names no script, has another
 * argument than `--` after it, or `--d8` without a path after `=`, or the
 * script's options aren't `bench()`'s, as `parseOptions()` describes.
 * @throws {RangeError} If a number of the script's options is out of its
 * range.
 * @throws {SyntaxError} If a filter isn't a regular expression.
 * @throws {Error} With `--v8-check` or `--v8-max-bytecode`, before d8
 * runs: the check needs Node's traced run. If the directory of `--json`
 * can't be written to, with `--processes`, which it checks before d8 runs.
 * If d8 can't be started, as when the PATH has no `d8`, if a run of
 * `--processes` fails, as `runInD8Processes()` describes, or if the traced
 * run fails, or writes no traces, as `runTracedInD8()` and
 * `reportTracedRun()` describe.
 */
export async function runD8Command(args: string[]): Promise<number> {
    const command = readCommand(args);
    const options = parseOptions(command.args);
    const { json, processes, v8Report, v8Filter } = options;
    checkNoV8Check(options);
    const run = await withBuildPaths(command, options);
    const print = json === '-' ? printError : printLine;

    const exit =
        processes > 1
            ? await runInD8Processes(run, {
                  processes,
                  json,
                  print
              })
            : await runInD8Once(run);
    if (exit !== 0 || !v8Report) {
        return exit;
    }

    const traced = await runTracedInD8({
        ...run,
        args: withoutOptions(run.args, TRACED_RUN_OPTIONS)
    });
    const version = parseLoggedVersion(traced.codeLog);
    const lines = await reportTracedRun(run.script, traced, {
        filter: v8Filter,
        engine: version == null ? 'd8' : `d8 ${version}`
    });
    for (const line of lines) {
        print(line);
    }

    return 0;
}

/**
 * The run, with a short script before it that gives d8 the absolute paths
 * of `--base` and `--head`, as `D8_BUILDS` describes, if it has them
 *
 * @throws {TypeError} If it has one of them only, or a directory, or both
 * name the same file.
 * @throws {Error} If a build's module is missing.
 */
async function withBuildPaths(
    run: D8Run,
    { base, head }: Pick<CommandOptions, 'base' | 'head'>
): Promise<D8Run> {
    if (base == null && head == null) {
        return run;
    }

    const builds = await resolveBuilds(buildsToCompare({ base, head }));
    const paths = Object.values(builds).map(({ module, url }) => ({
        module,
        url: fileURLToPath(url)
    }));
    // Before the user's flags, as --module applies to the next script
    const flags = [
        '-e',
        `globalThis[Symbol.for('${D8_BUILDS}')] = ${JSON.stringify(paths)}`,
        ...run.flags
    ];
    return { ...run, flags };
}

/**
 * Reads benk-d8's command line, which is d8's: d8's flags, the script, and
 * `--` before the script's options. The script is the first argument that
 * isn't a flag, so a flag with a value takes it after `=`, as d8's
 * `--stack-size=2000`, and benk-d8's own `--d8=<path>`.
 *
 * @throws {TypeError} If it names no script, has another argument than
 * `--` after it, or `--d8` without a path after `=`.
 */
function readCommand(args: string[]): D8Run {
    let d8 = DEFAULT_D8;
    const flags: string[] = [];

    for (let at = 0; at < args.length; at++) {
        const arg = args[at];
        if (arg.startsWith(D8_OPTION) || arg === '--d8') {
            d8 = arg.slice(D8_OPTION.length);
            if (d8 === '') {
                throw new TypeError(
                    `Expected the path of d8's binary in ${D8_OPTION}<path>, got ${arg}`
                );
            }
        } else if (arg.startsWith('-')) {
            flags.push(arg);
        } else {
            return { d8, flags, script: arg, args: scriptOptions(args, at) };
        }
    }

    throw new TypeError(
        'Expected a script to run in d8, as benk-d8 bench.mjs -- --v8-report, got none'
    );
}

/**
 * The script's options: the arguments after the `--` that follows the
 * script, as d8 passes a script those
 *
 * @throws {TypeError} If another argument follows the script, which d8
 * would take for another script or flag of its own.
 */
function scriptOptions(args: string[], script: number): string[] {
    const next = args.at(script + 1);
    if (next != null && next !== '--') {
        throw new TypeError(
            `Expected -- after the script, before its options, as d8 takes them, got ${next}`
        );
    }

    return args.slice(script + 2);
}

/**
 * Runs d8 on the script once, with its stdout on benk-d8's, and returns the
 * code that it exited with
 */
async function runInD8Once(run: D8Run): Promise<number> {
    const { exit } = await runD8(
        { ...run, args: withoutOptions(run.args, WRAPPER_OPTIONS) },
        'inherit'
    );

    return exit;
}

/** How `runInD8Processes()` runs the script, and where its output goes */
interface D8ProcessesOptions {
    /** The runs of d8 in all, more than 1 */
    processes: number;
    /** The script's `--json`, which benk-d8 writes, or none */
    json: string | undefined;
    /** Prints a line where the tables go: to stdout, or to stderr */
    print: (line: string) => void;
}

/**
 * Runs d8 on the script in several processes, one after another, and
 * returns the code that benk-d8 exits with. d8 can't read the environment,
 * so a short script sets a global symbol before the script loads, which
 * tells its `bench()` what the run is, as `D8ProcessRun` describes. Each
 * run records the results of each of its calls of `bench()` in a file of
 * benk-d8's, as a run of `--processes` in Node does.
 *
 * The first run's output shows where the tables go, and its `bench()`
 * calls `after`. The others print nothing, and don't. Only if one of them
 * fails does the end of its stdout show, on stderr, before the error:
 * d8 prints an uncaught error to stdout, not to stderr, and a script's own
 * output would repeat in each run if it all showed. Then, for each call
 * of `bench()` in the first run, in their order, benk-d8 prints each
 * variant's ratio in each run, and writes the results where the script's
 * `--json` says, with the other runs': a file has the last call's, as
 * each call of Node's `bench()` writes it again. For a script that compares
 * builds, another global symbol makes the runs that `firstBuildIn()` names
 * load head first, and the comparison across the runs takes the place of
 * the ratios of each pair.
 *
 * The tables across processes come after the first run's output, with what
 * its `after` printed, and not after each call's own tables, as in Node:
 * the first run has ended by the time the others have measured.
 *
 * @throws {Error} If the directory of `--json` can't be written to, which
 * it checks before d8 runs, if a run after the first exits with another
 * code than 0, once the end of its stdout is on stderr, if a run records
 * no results, as when its script didn't call `bench()`, or fewer calls than
 * the first, or if it measured other groups than the first.
 */
async function runInD8Processes(
    run: D8Run,
    { processes, json, print }: D8ProcessesOptions
): Promise<number> {
    if (json != null && json !== '-') {
        await checkDirectory(json);
    }

    return inTemporaryDirectory(async directory => {
        const args = withoutOptions(run.args, PROCESS_RUN_OPTIONS);
        const runs: RecordedRun[] = [];

        for (let number = 1; number <= processes; number++) {
            const file = join(directory, `${number}.jsonl`);
            const stdout =
                number > 1 ? 'tail' : json === '-' ? 'stderr' : 'inherit';
            const flags = [
                ...processRunFlags({ file, first: number === 1 }, number),
                ...run.flags
            ];

            const end = await runD8({ ...run, flags, args }, stdout);
            if (end.exit !== 0 && number === 1) {
                return end.exit;
            }
            const name = `run ${number} of ${processes} of ${run.script} in d8`;
            if (end.exit !== 0) {
                process.stderr.write(end.stdout);
                throw new Error(
                    `Expected ${name} to exit with 0, got ${end.exit}`
                );
            }
            runs.push({ name, calls: await readCalls(file, name) });
        }

        const [first, ...others] = runs;
        for (const [call, result] of first.calls.entries()) {
            // A call that another started before it, and that didn't end
            if (result == null) {
                continue;
            }

            const across = acrossD8Processes(
                result,
                others.map(other => callOf(other, call))
            );
            const lines =
                across.builds == null
                    ? formatProcesses(across.processes)
                    : formatBuilds(across.builds);
            for (const line of lines) {
                print(line);
            }
            await writeJson(json, across, writeStdout);
        }

        return 0;
    });
}

/** What a run of `--processes` in d8 recorded */
interface RecordedRun {
    /** The run, as an error names it */
    name: string;
    /** The results of each of its calls of `bench()`, by the call's number */
    calls: RunResult[];
}

/**
 * d8's flags that tell a run of `--processes` what it is, and which build
 * to load first, by its number from 1, each as a short script that sets a
 * global symbol. They come before the user's flags, as `--module` applies
 * to the next script.
 */
function processRunFlags(processRun: D8ProcessRun, number: number): string[] {
    return [
        '-e',
        `globalThis[Symbol.for('${D8_PROCESS_RUN}')] = ${JSON.stringify(processRun)}`,
        ...(firstBuildIn(number) === 'head'
            ? ['-e', `globalThis[Symbol.for('${D8_FIRST_BUILD}')] = 'head'`]
            : [])
    ];
}

/**
 * The results of a call of `bench()` in a run after the first
 *
 * @throws {Error} If the run didn't record the call, as when its script
 * called `bench()` fewer times.
 */
function callOf({ name, calls }: RecordedRun, call: number): RunResult {
    const result = calls.at(call);
    if (result == null) {
        const made = calls.filter(recorded => recorded != null).length;
        throw new Error(
            `Expected ${name} to call bench() ${call + 1} times or more, as the first run has, got ${made}`
        );
    }

    return result;
}

/**
 * The first run's results with the other runs', and each variant's ratio in
 * each, and the comparison of builds across the runs, if the first has
 * one, using the build and load order that each process recorded
 */
function acrossD8Processes(
    first: RunResult,
    others: RunResult[]
): RunResult & { processes: Processes } {
    const result = withProcesses(
        first,
        others.map(({ date, runtime, groups }) => ({ date, runtime, groups }))
    );
    if (first.builds == null) {
        return result;
    }

    const { base, head, loadedFirst, variants } = first.builds;
    // Each run is one process, which recorded the build that it loaded first
    const loadedFirstInOthers = others.flatMap(
        run => run.builds?.loadedFirst ?? []
    );

    return withBuilds(result, {
        base,
        head,
        loadedFirst: [...loadedFirst, ...loadedFirstInOthers],
        origins: variants
    });
}

/**
 * The results that a run of d8 recorded of each of its calls of `bench()`,
 * by the call's number
 *
 * @throws {Error} If it recorded none, as when its script didn't call
 * `bench()`, or was built with a version of benk that records none, or
 * results of another schema.
 */
async function readCalls(file: string, name: string): Promise<RunResult[]> {
    // Recorded by benk/d8's bench(), as `formatProcessRecord()` writes them
    const calls = await readRecorded<RunResult>(file);
    const schema = calls.find(result => result != null)?.schema;
    if (schema !== RESULT_SCHEMA) {
        throw new Error(
            `Expected ${name} to record results of schema ${RESULT_SCHEMA}, got ${schema ?? 'none'}: rebuild the script with the same version of benk as benk-d8, whose bench() records each of its calls`
        );
    }

    return calls;
}

/**
 * Runs d8 on a script, with its stderr on this process's, and its stdout as
 * `stdout` says, and returns how it ended
 *
 * @throws {Error} If d8 can't be started, as when the PATH has no `d8`.
 */
async function runD8(
    { d8, flags, script, args }: D8Run,
    stdout: D8Stdout
): Promise<D8End> {
    try {
        const end = await runProcess(d8, [...flags, script, '--', ...args], {
            stdin: 'inherit',
            stdout,
            stderr: 'inherit'
        });

        return {
            exit: typeof end.exit === 'number' ? end.exit : 1,
            stdout: end.stdout
        };
    } catch (error) {
        throw new Error(
            `Expected to run d8, V8's shell, as ${d8}, got ${reasonOf(error)}: install it, as with brew install v8, or give the path of its binary with ${D8_OPTION}<path>`,
            { cause: error }
        );
    }
}

/** What an error says, briefly: a system error's code, as ENOENT, or its message */
function reasonOf(error: unknown): string {
    return error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string'
        ? error.code
        : String(error);
}

function printLine(line: string): void {
    console.log(line);
}

function printError(line: string): void {
    console.error(line);
}

function writeStdout(text: string): void {
    process.stdout.write(text);
}
