import oxlint from '@snovader/oxc-config/oxlint';
import hypotes from '@snovader/oxc-config/oxlint/hypotes';
import { defineConfig } from 'oxlint';

/** Imports of an entry point by its private path */
const ENTRY_POINTS = {
    regex: '^#source/(index|core|d8)$',
    message:
        'Import an entry point by the name that the package exports it under.'
};

export default defineConfig({
    // The tests run on hypotes, whose rules see what they declare and expect
    extends: [oxlint, hypotes],
    ignorePatterns: [
        '.yarn',
        'dist',
        // Bundles as rolldown writes them, whose positions the fixtures of
        // their traced runs name
        'test/fixtures/v8/bundled/bench.mjs',
        'test/fixtures/v8/d8/bench.mjs',
        // V8's natives syntax, as `%OptimizeFunctionOnNextCall()`, which
        // neither tool parses
        'test/fixtures/v8/over-budget.mjs'
    ],
    rules: {
        // A module in a parent directory is imported by a private path of
        // package.json's `imports`, such as `#source/core/types`, rather than
        // by `../`
        'import/no-relative-parent-imports': 'error',
        // An entry point is imported by the name that package.json's
        // `exports` give it, `@snovader/benk` or `@snovader/benk/core`, which
        // names the bundle when the tests run on it
        'eslint/no-restricted-imports': ['error', { patterns: [ENTRY_POINTS] }]
    },
    overrides: [
        {
            // The core runs on any JavaScript runtime: what's particular to
            // Node, such as `node:v8`'s heap statistics, stays in
            // `source/node`. The core's entry point is as free of them, and
            // so is d8's runtime, with its entry point, since d8 has none of
            // Node's modules.
            files: [
                'source/core/**',
                'source/core.ts',
                'source/d8/**',
                'source/d8.ts'
            ],
            rules: {
                'eslint/no-restricted-imports': [
                    'error',
                    {
                        patterns: [
                            ENTRY_POINTS,
                            {
                                regex: '^(node:|#source/node/)',
                                message:
                                    "Keep the core and d8's runtime free of Node's modules: a runtime provides what's particular to its host through `Runtime`."
                            }
                        ]
                    }
                ]
            }
        },
        {
            // The benchmarks whose traced runs and source maps are the
            // fixtures, whose source stays as it was captured
            files: [
                'test/fixtures/v8/bench.ts',
                'test/fixtures/v8/bundled/sum.ts'
            ],
            rules: { 'snovader/no-readonly-types': 'off' }
        }
    ]
});
