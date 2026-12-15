// The package's tarball that `yarn pack:all` packed, or CI's Pack job, which
// the bundle's tests and the consumer's take rather than packing it again
import { join, resolve } from 'node:path';
import { pack, PACKED_VARIABLE } from '@snovader/pack';

/** The repository's root, which holds the package */
export const REPOSITORY = join(import.meta.dirname, '..', '..');

/** Where `yarn pack:all` packs the package, as `yarn pack --out` names it */
const LOCAL_PACKED = join(REPOSITORY, 'packed');

/**
 * Returns the absolute path of the package's tarball in the directory that
 * `SNOVADER_PACKED` names, as CI's tests take the one that its Pack job
 * uploaded, or else in `packed/`. Throws if there's none, rather than
 * packing, so that the tests never run on another build than the one that's
 * published. Throws as well unless `publishConfig` exports what package.json
 * does, and unless the tarball holds each file that its manifest names.
 */
export function packedTarball(): string {
    // An empty variable names no directory either, and `pack()` would pack
    // eslint-disable-next-line typescript/prefer-nullish-coalescing -- '' too
    process.env[PACKED_VARIABLE] ||= LOCAL_PACKED;

    // `pack()` packs into its second argument only without the variable
    const tarball = pack(REPOSITORY, LOCAL_PACKED);

    // The variable may name a relative directory, which the consumer's npm
    // would resolve from the consumer's own directory
    return resolve(tarball);
}
