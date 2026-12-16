// What the traced run of `--v8-report` writes to its stdout among V8's
// traces, so that the process that runs it can place them: which `bench()`
// call each compilation and deoptimization was in, which group's timed
// rounds, and where each variant's `run` starts. A marker is a line of its
// own, which the reader cuts out of the output before it parses V8's lines.
//
// V8 writes its traces on the main thread, while JavaScript waits, and the
// traced run compiles on it too. Where V8's stdout isn't buffered, a marker
// that JavaScript writes falls after the lines that V8 wrote before it, and
// between two of them, but for a rare one within a line, which the reader
// places at the line's start. Of 300 functions, each made hot between two
// markers, all 1,050 compilations and deoptimizations were between the
// right markers, on Node 24.22.3, 26.13.0 and 27.0.0-alpha on macOS. Where
// it's buffered, as on Windows, `markersInOrder()` says why the markers
// fall elsewhere, and the reader uses only what they say, not where they
// are.
//
// V8's lines don't say which `bench()` call they're of. Where calls measure
// at the same time, as when a script starts one before another has
// returned, the markers can't tell one call's lines from another's, so the
// reader places neither's, as `readTracedOutput()` describes.
import { writeSync } from 'node:fs';
import type { Role } from '#source/core/types';
import { parseTrace, type SourcePosition, type V8Trace } from './v8-trace.ts';

/** What starts a marker's line, before its JSON */
const PREFIX = 'benk-traced-run ';

/** A variant as the traced run measured it */
export interface TracedVariant {
    /** Its name in the results */
    name: string;
    role: Role;
    /**
     * Where its `run` starts, as V8 places it, before any source map, or
     * null where the traced run couldn't read it
     */
    run: SourcePosition | null;
}

/** A group as the traced run measured it */
export interface TracedGroup {
    name: string;
    variants: TracedVariant[];
}

/**
 * A marker of the traced run, of the `bench()` call that it numbers from 0
 * in its process:
 *
 * - `start`: the call starts measuring.
 * - `timed` and `done`: its group, by its index in the results, starts its
 *   timed rounds, and is done with them.
 * - `end`: the call is done measuring.
 * - `variants`: its groups, after `end`.
 */
export type Marker =
    | { bench: number; event: 'start' | 'end' }
    | {
          bench: number;
          event: 'timed' | 'done';
          group: number;
      }
    | {
          bench: number;
          event: 'variants';
          groups: TracedGroup[];
      };

/**
 * Why the markers don't place a call's traces:
 *
 * - `buffered`: the markers fall out of order among V8's lines, as on
 *   Windows, as `markersInOrder()` describes.
 * - `overlapped`: the call measured while another call of the process did,
 *   and V8's lines don't say which call they're of.
 */
export type Unplaced = 'buffered' | 'overlapped';

/** What a traced run's stdout has of a `bench()` call of it */
export interface TracedBench {
    /**
     * V8's traces from the call's start to its end, or all of them where the
     * markers don't place them
     */
    trace: V8Trace;
    /**
     * The traces of each group's timed rounds, by the group's index: parts
     * of `trace`, with the same objects of its compilations and
     * deoptimizations. None where the markers don't place them.
     */
    timed: V8Trace[] | undefined;
    /** Why the markers don't place its traces, or null where they do */
    unplaced: Unplaced | null;
    /** Its groups, as the run measured them, or none if it didn't say */
    groups: TracedGroup[] | undefined;
}

/** What a traced run's stdout has, placed by its markers */
export interface MarkedOutput {
    /** All of V8's traces */
    trace: V8Trace;
    /** Each `bench()` call's, by its number */
    benches: Map<number, TracedBench>;
}

/**
 * Writes a marker to stdout in the traced run, with a write of its own
 * rather than through `process.stdout`, which can hold a write back and
 * write it after V8's next lines
 */
export function writeMarker(marker: Marker): void {
    const bytes = Buffer.from(`${PREFIX}${JSON.stringify(marker)}\n`);

    let written = 0;
    while (written < bytes.length) {
        try {
            written += writeSync(1, bytes, written);
        } catch (error) {
            // A pipe that Node made non-blocking, as `process.stdout` does,
            // is full until the process that runs this one reads it
            if (!isAgain(error)) {
                throw error;
            }
        }
    }
}

/**
 * Whether the traced run's markers fall among V8's lines where V8 wrote
 * them. V8 prints its traces through the C runtime's `stdout`, whose
 * buffering Node turns off on POSIX only, in `src/node.cc`. On Windows, V8's
 * lines reach the pipe in chunks of that buffer, and a marker falls between
 * two chunks: before lines that V8 wrote before it, and often within one.
 * Node has no function that empties the buffer.
 */
export function markersInOrder(): boolean {
    return process.platform !== 'win32';
}

/**
 * Reads V8's traces from a traced run's stdout, with its markers cut out of
 * them, wherever they fall. Where the markers fall in order, it places the
 * traces by them: each `bench()` call's, and each of its groups' timed
 * rounds'. It doesn't where they don't: each call then has all of the
 * traces, and none of timed rounds.
 *
 * Nor does it place the traces of a call that measured while another did,
 * from its `start` to its `end`, as V8's lines don't say which call they're
 * of: it treats each such call, the earlier too, as where the markers fall
 * out of order. A call that measured alone keeps its own traces, before or
 * after others that overlapped. A call's `variants`, which come after its
 * `end`, measure nothing, and overlap no other call.
 *
 * A marker in order still falls within a line of the output now and then:
 * in one run in CI, on Linux with Node 24.22.3, against none in 22 runs
 * since on macOS and on Linux arm64. The line's start came before the marker,
 * and its end after. It places the marker at the line's start, so that the
 * line, joined again, comes after it whole.
 */
export function readTracedOutput(
    output: string,
    inOrder: boolean = markersInOrder()
): MarkedOutput {
    const { pieces, markers } = cutMarkers(output);
    const segments = new Segments(inOrder);
    const placed = inOrder ? atLineStarts(pieces) : pieces;

    for (const [i, marker] of markers.entries()) {
        segments.add(placed[i]);
        segments.mark(marker);
    }
    segments.add(placed[markers.length]);

    return segments.build();
}

/**
 * The pieces of an output between its markers, with each piece's end within
 * a line moved to the start of the next piece, so that each marker falls at
 * the start of the line that it fell within. Their text is the same.
 */
function atLineStarts(pieces: string[]): string[] {
    const moved = [...pieces];

    for (let i = 0; i < moved.length - 1; i++) {
        const piece = moved[i];
        const lineStart = piece.lastIndexOf('\n') + 1;
        moved[i] = piece.slice(0, lineStart);
        moved[i + 1] = piece.slice(lineStart) + moved[i + 1];
    }

    return moved;
}

/**
 * The markers of an output, and the pieces of the output around them: the
 * text before each marker, and then the text after the last
 */
function cutMarkers(output: string): {
    pieces: string[];
    markers: Marker[];
} {
    const pieces: string[] = [];
    const markers: Marker[] = [];
    let from = 0;

    for (
        let at = output.indexOf(PREFIX);
        at !== -1;
        at = output.indexOf(PREFIX, at + 1)
    ) {
        // A marker's JSON has no line break in it
        const end = output.indexOf('\n', at);
        const marker = markerOf(
            output.slice(at + PREFIX.length, end === -1 ? undefined : end)
        );
        if (marker == null) {
            continue;
        }

        pieces.push(output.slice(from, at));
        markers.push(marker);
        from = end === -1 ? output.length : end + 1;
    }
    pieces.push(output.slice(from));

    return { pieces, markers };
}

/** The marker of a marker's JSON, or none if it isn't one */
function markerOf(json: string): Marker | undefined {
    try {
        // Written by `writeMarker()`, unless the script wrote the same start
        return JSON.parse(json) as Marker;
    } catch {
        return undefined;
    }
}

/**
 * A part of the output between two markers, and where it is: in the call
 * that measured alone, if one did, and in its group's timed rounds
 */
interface Segment {
    bench: number | undefined;
    group: number | undefined;
    trace: V8Trace;
}

/**
 * The parts of a traced run's output between its markers, as they come, or
 * all of it as one, where the markers don't place it
 */
class Segments {
    readonly #placed: boolean;
    readonly #segments: Segment[] = [];
    readonly #groups = new Map<number, TracedGroup[]>();
    readonly #benches = new Set<number>();
    /**
     * The calls that are measuring, by their numbers, each with the group
     * whose rounds are timed, if one's are
     */
    readonly #measuring = new Map<number, number | undefined>();
    /** The calls that measured while another did */
    readonly #overlapped = new Set<number>();
    #text = '';

    constructor(placed: boolean) {
        this.#placed = placed;
    }

    add(text: string): void {
        this.#text += text;
    }

    mark(marker: Marker): void {
        this.#benches.add(marker.bench);
        if (!this.#placed) {
            if (marker.event === 'variants') {
                this.#groups.set(marker.bench, marker.groups);
            }
            return;
        }

        this.#close();

        switch (marker.event) {
            case 'start':
                this.#start(marker.bench);
                break;
            case 'timed':
                this.#measuring.set(marker.bench, marker.group);
                break;
            case 'done':
                this.#measuring.set(marker.bench, undefined);
                break;
            case 'end':
                this.#measuring.delete(marker.bench);
                break;
            case 'variants':
                this.#groups.set(marker.bench, marker.groups);
                break;
        }
    }

    build(): MarkedOutput {
        this.#close();

        const trace = joined(this.#segments.map(segment => segment.trace));
        const benches = new Map<number, TracedBench>();
        for (const bench of this.#benches) {
            const unplaced = this.#unplaced(bench);
            benches.set(
                bench,
                unplaced == null
                    ? this.#benchOf(bench)
                    : {
                          trace,
                          timed: undefined,
                          unplaced,
                          groups: this.#groups.get(bench)
                      }
            );
        }

        return { trace, benches };
    }

    /**
     * Starts measuring a call, which overlaps each call that is measuring,
     * as each of those overlaps it
     */
    #start(bench: number): void {
        if (this.#measuring.size > 0) {
            this.#overlapped.add(bench);
            for (const other of this.#measuring.keys()) {
                this.#overlapped.add(other);
            }
        }

        this.#measuring.set(bench, undefined);
    }

    #unplaced(bench: number): Unplaced | null {
        if (!this.#placed) {
            return 'buffered';
        }

        return this.#overlapped.has(bench) ? 'overlapped' : null;
    }

    /**
     * Parses the text since the last marker, which a compilation or a
     * deoptimization doesn't span, as V8 writes each while JavaScript waits.
     * It's of a call only where that call is the one measuring: text while
     * several are is of no call, as each of them overlapped.
     */
    #close(): void {
        const [measuring] = this.#measuring.size === 1 ? this.#measuring : [];

        this.#segments.push({
            bench: measuring?.[0],
            group: measuring?.[1],
            trace: parseTrace(this.#text)
        });
        this.#text = '';
    }

    #benchOf(bench: number): TracedBench {
        const segments = this.#segments.filter(s => s.bench === bench);
        const timed: V8Trace[] = [];
        for (const { group, trace } of segments) {
            if (group != null) {
                timed[group] = joined([timed[group] ?? EMPTY, trace]);
            }
        }

        return {
            trace: joined(segments.map(segment => segment.trace)),
            timed: Array.from(timed, trace => trace ?? EMPTY),
            unplaced: null,
            groups: this.#groups.get(bench)
        };
    }
}

const EMPTY: V8Trace = { compilations: [], deoptimizations: [], turbofan: [] };

/** Traces one after another, as one */
function joined(traces: V8Trace[]): V8Trace {
    return {
        compilations: traces.flatMap(trace => trace.compilations),
        deoptimizations: traces.flatMap(trace => trace.deoptimizations),
        turbofan: traces.flatMap(trace => trace.turbofan)
    };
}

function isAgain(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'EAGAIN';
}
