// The entry point of benk for d8, the V8 shell, `@snovader/benk/d8`, which
// loads none of Node's modules: d8's runtime, and a `bench()` that runs a
// benchmark script with it. A script that measures without `bench()` imports
// the rest from `@snovader/benk/core`, and passes a `D8Runtime` as the
// `runtime` option. It exports what compiles strings too, which the core
// leaves out, as d8 does compile them.
export { compiledCopy, compiledFrom } from './compiling/compiled-copy.ts';
export { inTurn } from './compiling/in-turn.ts';
export { bench, compareBuilds } from './d8/bench.ts';
export { D8Runtime } from './d8/runtime.ts';
export type { AfterBench, BenchOptions } from './core/command-line.ts';
