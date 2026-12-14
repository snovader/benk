// A benchmark script for `--v8-check`'s test of a call after one that
// failed: its first call of `bench()` throws from a variant's `run`, which
// the script catches, and its second measures as any other, which the fake
// runtime times.
import { bench } from '@snovader/benk';
import { FakeRuntime } from '#test/fake-runtime';

const runtime = new FakeRuntime();

await bench(
    [
        {
            name: 'fails',
            variants: [
                runtime.variant('base', 50),
                {
                    name: 'throws',
                    run: () => {
                        throw new Error('The variant fails');
                    }
                }
            ]
        }
    ],
    { runtime }
).catch(() => undefined);

await bench(
    [
        {
            name: 'measures',
            variants: [
                runtime.variant('base', 50),
                runtime.variant('faster', 20)
            ]
        }
    ],
    { runtime }
);
