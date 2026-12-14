/**
 * The global symbol that benk-d8 sets before loading the script in each run
 * of `--processes`, to a `D8ProcessRun`: d8 can't read the environment,
 * which tells a run of Node's what it's for
 */
export const D8_PROCESS_RUN = 'benk.d8.processRun';

/** What a run of benk-d8's `--processes` is told */
export interface D8ProcessRun {
    /**
     * The file of benk-d8's that the run records each call's results in, as
     * a run of `--processes` in Node records them
     */
    file: string;
    /**
     * Whether it's the first run, whose output shows, or one after it,
     * whose output benk-d8 drops
     */
    first: boolean;
}

/**
 * The global symbol that benk-d8 sets before loading the script in a run of
 * `--processes` that loads head first, to `'head'`
 */
export const D8_FIRST_BUILD = 'benk.d8.firstBuild';

/**
 * The global symbol that benk-d8 sets before loading the script, to the
 * original module arguments paired with their absolute paths. A script can
 * override the arguments or swap the builds. d8 resolves an import from the
 * module that imports it, which is benk's
 */
export const D8_BUILDS = 'benk.d8.builds';
