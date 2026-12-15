// A benchmark script for the tests of `--v8-report` in a script that calls
// `bench()` more than once, with functions that V8 compiles. Each run of it
// writes a line to the file that `TRACED_CALLS_RUNS` names, before it
// measures: `traced` for a run with V8's traces, and `first` for another.
// It writes nothing to stdout itself, where `--json -` writes each call's
// results.
//
// It calls `bench()` three times, one after another, each with a group of
// its own:
//
// - `whole`, with the script's options;
// - `sums`, with `--v8-filter ^sum$` after them;
// - `checked`, with `--v8-check --v8-max-bytecode 100000` after them.
//
// After the first call, it renames each function of its results' V8
// report to `changed`, and drops its tiers, which no later call's results
// should have.
//
// `TRACED_CALLS` changes what it does:
//
// - `one`: it calls `bench()` for `whole` only.
// - `overlapping`: it starts the three calls at once, and awaits them
//   together, without changing any results.
// - `fails-once`: its first traced run exits with 1 before it measures, as
//   a file `failed` beside the counter says. The first call's error goes to
//   `error` beside the counter, and the script carries on.
// - `switches`: the first call's `after`, which the traced run doesn't
//   call, sets `TRACED_CALLS_SUM` to `replacement`, which has the later
//   calls' `sum` variant call `replacement()` in place of `sum()`.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bench, type Group, type RunResult } from '@snovader/benk';

const counter = process.env.TRACED_CALLS_RUNS ?? '';
const mode = process.env.TRACED_CALLS;
const traced = process.execArgv.includes('--trace-opt');
appendFileSync(counter, traced ? 'traced\n' : 'first\n');

const failed = join(dirname(counter), 'failed');
if (traced && mode === 'fails-once' && !existsSync(failed)) {
    writeFileSync(failed, '');
    process.exit(1);
}

const values = Array.from({ length: 1000 }, (_, i) => i);

function sum(numbers: number[]): number {
    let total = 0;
    for (let i = 0; i < numbers.length; i++) {
        total += numbers[i];
    }

    return total;
}

/** The sum by another loop, which `switches` selects */
function replacement(numbers: number[]): number {
    let total = 0;
    for (const number of numbers) {
        total += number;
    }

    return total;
}

/** The largest of numbers that aren't negative, which stays an integer */
function largest(numbers: number[]): number {
    let found = 0;
    for (let i = 0; i < numbers.length; i++) {
        found = numbers[i] > found ? numbers[i] : found;
    }

    return found;
}

function group(name: string): Group {
    const sumOf =
        process.env.TRACED_CALLS_SUM === 'replacement' ? replacement : sum;

    return {
        name,
        variants: [
            { name: 'sum', run: () => sumOf(values) },
            { name: 'largest', run: () => largest(values) }
        ]
    };
}

const args = process.argv.slice(2);
const calls = [
    () =>
        bench([group('whole')], {
            after:
                mode === 'switches'
                    ? () => {
                          process.env.TRACED_CALLS_SUM = 'replacement';
                      }
                    : undefined
        }),
    () => bench([group('sums')], { args: [...args, '--v8-filter', '^sum$'] }),
    () =>
        bench([group('checked')], {
            args: [...args, '--v8-check', '--v8-max-bytecode', '100000']
        })
];

if (mode === 'one') {
    await calls[0]();
} else if (mode === 'overlapping') {
    await Promise.all(calls.map(call => call()));
} else {
    const [first, ...later] = calls;
    try {
        change(await first());
    } catch (error) {
        writeFileSync(join(dirname(counter), 'error'), String(error));
    }
    for (const call of later) {
        await call();
    }
}

/** Changes the functions of the results' V8 report, as a caller may */
function change({ v8Report }: RunResult): void {
    for (const fn of v8Report?.functions ?? []) {
        fn.name = 'changed';
        fn.tiers.length = 0;
    }
}
