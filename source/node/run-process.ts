// A child process, run to its end: Node's for the runs of `--processes` and
// the traced run, and d8's for benk-d8. Each says where the child's streams
// go, and reads how it exited.
import { spawn } from 'node:child_process';

/** Where a child's streams go, and its environment */
export interface ProcessOptions {
    /** This process's, or nothing by default */
    stdin?: 'inherit';
    /**
     * Collected, dropped, this process's stdout, or this process's stderr,
     * as for `--json -`, whose stdout has only the JSON
     */
    stdout: 'collect' | 'drop' | 'inherit' | 'stderr';
    /** Collected, or this process's stderr, so that its errors show */
    stderr: 'collect' | 'inherit';
    /** Its environment, or this process's by default */
    env?: NodeJS.ProcessEnv;
}

/** What a process wrote, and how it exited */
export interface ProcessEnd {
    /** What it wrote to stdout, if that's collected, or else '' */
    stdout: string;
    /** What it wrote to stderr, if that's collected, or else '' */
    stderr: string;
    /** Its exit code, or the signal that ended it */
    exit: number | NodeJS.Signals | null;
}

const STDOUT = {
    collect: 'pipe',
    drop: 'ignore',
    inherit: 'inherit',
    stderr: 2
} as const;

/**
 * Runs a command with the arguments, to its end, whatever its exit code
 *
 * @throws {Error} If it can't be started, with Node's error.
 */
export function runProcess(
    command: string,
    args: string[],
    { stdin, stdout, stderr, env }: ProcessOptions
): Promise<ProcessEnd> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            env,
            stdio: [
                stdin ?? 'ignore',
                STDOUT[stdout],
                stderr === 'collect' ? 'pipe' : 'inherit'
            ]
        });
        const written = { stdout: [] as string[], stderr: [] as string[] };

        for (const name of ['stdout', 'stderr'] as const) {
            // Null unless it's collected
            child[name]?.setEncoding('utf8');
            child[name]?.on('data', (chunk: string) => {
                written[name].push(chunk);
            });
        }
        child.on('error', reject);
        child.on('close', (code, signal) => {
            resolve({
                stdout: written.stdout.join(''),
                stderr: written.stderr.join(''),
                exit: code ?? signal
            });
        });
    });
}
