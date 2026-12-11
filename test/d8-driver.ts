// A script that `d8.test.ts` bundles and runs in d8: it runs `bench()` of
// `@snovader/benk/d8` with the arguments that d8 passes it, on a group of a
// sync and an async variant, on a group whose variant allocates a typed array
// of 1 KiB, and on a group whose variant throws, and prints a line of its own
// after the tables. If `bench()` throws, it prints the error, and the
// variants' calls until then, as JSON on the last line of stdout.
import { bench } from '@snovader/benk/d8';

let calls = 0;
try {
    await bench(
        [
            {
                name: 'calls',
                variants: [
                    { name: 'sync', run: () => calls++ },
                    {
                        name: 'async',
                        async: true,
                        run: () => Promise.resolve(calls++)
                    }
                ]
            },
            {
                name: 'buffers',
                variants: [
                    { name: 'Float64Array', run: () => new Float64Array(128) }
                ]
            },
            {
                name: 'throws',
                variants: [
                    {
                        name: 'throw',
                        run: () => {
                            throw new Error('Thrown by the variant');
                        }
                    }
                ]
            }
        ],
        {
            after: (print, { groups }) => {
                print(`${groups.length} group measured`);
            }
        }
    );
} catch (error) {
    console.log(JSON.stringify({ error: String(error), calls }));
}
