// Replaces dist/ with the build in the package's packed tarball, so that
// `yarn test:bundle` runs the tests on the files that are published, rather
// than on a build of its own. It empties dist/ first, so that no file of an
// earlier build stays, and checks that the `benk-dist` condition, which the
// bundle's tests run with, resolves each entry point to an unpacked file.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTarball, succeed } from '@snovader/pack';
import { packedTarball, REPOSITORY } from './tarball.ts';

/** The condition of package.json's exports that names the bundle */
const DIST_CONDITION = 'benk-dist';

/** The folder that the bundle's tests import, and the tarball's own */
const DIST = join(REPOSITORY, 'dist');

/** The tarball's files in dist/, as `./dist/index.js` */
function distFilesOf(tarball: string): string[] {
    return readTarball(tarball)
        .files.filter(file => file.startsWith('./dist/'))
        .sort();
}

/** The files in dist/, named as a tarball's are */
function unpackedFiles(): string[] {
    const files = readdirSync(DIST, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => relative(REPOSITORY, join(entry.parentPath, entry.name)));

    return files.map(file => `./${file.split(sep).join('/')}`).sort();
}

/**
 * The files that the package's entry points resolve to under the bundle's
 * condition, from the repository, as the tests import them
 */
function resolvedEntryPoints(): string[] {
    const { name, exports } = JSON.parse(
        readFileSync(join(REPOSITORY, 'package.json'), 'utf8')
    ) as { name: string; exports: Record<string, unknown> };
    const specifiers = Object.keys(exports).map(
        subpath => `${name}${subpath.slice(1)}`
    );

    const output = succeed(
        process.execPath,
        [
            `--conditions=${DIST_CONDITION}`,
            '--input-type=module',
            '--eval',
            'for (const specifier of process.argv.slice(1)) console.log(import.meta.resolve(specifier));',
            ...specifiers
        ],
        // Without the options of the script that runs this
        { cwd: REPOSITORY, env: { ...process.env, NODE_OPTIONS: undefined } }
    );

    return output.trimEnd().split(/\r?\n/);
}

const tarball = packedTarball();
const packed = distFilesOf(tarball);

rmSync(DIST, { recursive: true, force: true });
// By the tarball's name in its folder, as `readTarball()` reads it: Git for
// Windows' GNU tar takes the drive of a Windows path for a remote host
succeed(
    'tar',
    [
        '-xzf',
        basename(tarball),
        '-C',
        REPOSITORY,
        '--strip-components=1',
        'package/dist'
    ],
    { cwd: dirname(tarball) }
);

const unpacked = unpackedFiles();
if (unpacked.join('\n') !== packed.join('\n')) {
    throw new Error(
        `dist/ doesn't hold the files of ${tarball}:\n` +
            `packed: ${packed.join(', ')}\nunpacked: ${unpacked.join(', ')}`
    );
}

// By the real path, as Node resolves a module, where a symlink leads to the
// repository
const root = realpathSync(REPOSITORY);
const unpackedUrls = new Set(
    unpacked.map(file => pathToFileURL(join(root, file)).href)
);
for (const url of resolvedEntryPoints()) {
    if (!unpackedUrls.has(url)) {
        throw new Error(
            `The ${DIST_CONDITION} condition resolves ${url}, which isn't unpacked`
        );
    }
}

const hash = createHash('sha256').update(readFileSync(tarball)).digest('hex');
console.log(`${hash} ${tarball}`);
console.log(
    `dist/ holds its ${unpacked.length} files, which the ${DIST_CONDITION} condition imports`
);
