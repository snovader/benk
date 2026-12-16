// A child process, run to its end: Node's for the runs of `--processes` and
// the traced run, and d8's for benk-d8. Each says where the child's streams
// go, and reads how it exited.
import { spawn } from 'node:child_process';

/** Where a child's streams go, and its environment */
export interface ProcessOptions {
    /** This process's, or nothing by default */
    stdin?: 'inherit';
    /**
     * Collected, only its end kept, as `TAIL_LENGTH` says, dropped, this
     * process's stdout, or this process's stderr, as for `--json -`, whose
     * stdout has only the JSON
     */
    stdout: 'collect' | 'tail' | 'drop' | 'inherit' | 'stderr';
    /** Collected, or this process's stderr, so that its errors show */
    stderr: 'collect' | 'inherit';
    /** Its environment, or this process's by default */
    env?: NodeJS.ProcessEnv;
}

/** What a process wrote, and how it exited */
export interface ProcessEnd {
    /**
     * What it wrote to stdout, if that's collected, the end of it, if only
     * that's kept, or else ''
     */
    stdout: string;
    /** What it wrote to stderr, if that's collected, or else '' */
    stderr: string;
    /** Its exit code, or the signal that ended it */
    exit: number | NodeJS.Signals | null;
}

/**
 * The characters of stdout that `'tail'` keeps at most, from the start of a
 * line. d8 prints an uncaught error and its stack there, last, in a few
 * hundred characters, and before it whatever else the script printed, which
 * may be of any length: this keeps the error, and some of what led to it,
 * in memory of a size that doesn't grow with the output.
 */
const TAIL_LENGTH = 16_384;

const STDOUT = {
    collect: 'pipe',
    tail: 'pipe',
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
        const written = {
            stdout: new Written(stdout === 'tail' ? TAIL_LENGTH : Infinity),
            stderr: new Written(Infinity)
        };

        for (const name of ['stdout', 'stderr'] as const) {
            // Null unless it's collected
            child[name]?.setEncoding('utf8');
            child[name]?.on('data', (chunk: string) => {
                written[name].add(chunk);
            });
        }
        child.on('error', reject);
        child.on('close', (code, signal) => {
            resolve({
                stdout: written.stdout.text(),
                stderr: written.stderr.text(),
                exit: code ?? signal
            });
        });
    });
}

/** What a stream wrote: all of it, or its end, of a length at most */
class Written {
    readonly #limit: number;
    readonly #chunks: string[] = [];
    #length = 0;
    /** Whether it has dropped the start of what the stream wrote */
    #cut = false;

    constructor(limit: number) {
        this.#limit = limit;
    }

    add(chunk: string): void {
        this.#chunks.push(chunk);
        this.#length += chunk.length;
        // Twice the limit, so that each character is joined about twice
        if (this.#length > 2 * this.#limit) {
            this.#keep(this.#chunks.join('').slice(-this.#limit));
        }
    }

    /** What it wrote, from the start of a line if it dropped some */
    text(): string {
        const all = this.#chunks.join('');
        if (!this.#cut && all.length <= this.#limit) {
            return all;
        }

        const end = all.slice(-this.#limit);
        const line = end.indexOf('\n');
        return line === -1 ? end : end.slice(line + 1);
    }

    #keep(end: string): void {
        this.#chunks.length = 0;
        this.#chunks.push(end);
        this.#length = end.length;
        this.#cut = true;
    }
}
