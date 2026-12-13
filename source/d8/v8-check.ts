import type { CommandOptions } from '#source/core/command-line';

/**
 * Checks for the options of V8's check, which neither d8's `bench()` nor
 * benk-d8 carries out: the check needs Node's traced run, which reads where
 * each variant's `run` starts with Node's inspector, and marks the timed
 * rounds among the traces.
 *
 * @throws {Error} With `--v8-check`, or `--v8-max-bytecode`, which implies
 * it.
 */
export function checkNoV8Check({
    v8Check,
    v8MaxBytecode
}: Pick<CommandOptions, 'v8Check' | 'v8MaxBytecode'>): void {
    if (v8Check) {
        const option =
            v8MaxBytecode == null ? '--v8-check' : '--v8-max-bytecode';
        throw new Error(
            `Expected no ${option} in d8, nor in benk-d8: V8's check needs Node's traced run, which reads where each variant's run starts, and marks the timed rounds`
        );
    }
}
