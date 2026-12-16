// The timer loops of the hosts that compile strings, as Node and d8 do:
// each compiled with `new Function` from the core's source, which is the
// same in both, so their runtimes share it.
import { asyncTimerSource, timerSource } from '#source/core/timer-source';
import type { AsyncTimer, Timer } from '#source/core/types';

type AsyncFunctionConstructor = new (...source: string[]) => AsyncTimer;

const AsyncFunction = async function () {
    // The constructor of async functions, which isn't a global
}.constructor as AsyncFunctionConstructor;

/**
 * The timer loops created in the process, which numbers each loop's source:
 * identical sources would share their compiled code and feedback through
 * V8's compilation cache. The runtimes of one process number their loops
 * together.
 */
let timers = 0;

/** A timer loop of its own, compiled from a source that no other loop has */
export function compileTimer(): Timer {
    // oxlint-disable-next-line typescript/no-implied-eval -- A timer loop of its own for each variant
    return new Function('run', 'repetitions', timerSource(timers++)) as Timer;
}

/** A timer loop like `compileTimer()`'s, which awaits each call */
export function compileAsyncTimer(): AsyncTimer {
    return new AsyncFunction('run', 'repetitions', asyncTimerSource(timers++));
}
