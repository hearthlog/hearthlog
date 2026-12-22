import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function packageFile({ name, version }) {
    const file = `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
    if (!/^[\w.-]+\.tgz$/.test(file)) throw new Error('Invalid release filename');
    return file;
}

// Hash an exact, ordered set. The expected digest comes from a different
// channel (job output or coordinator checkpoint), never from the archive.
export function bundleDigest(directory, manifests) {
    const expected = manifests.map(packageFile).sort();
    const files = readdirSync(directory).sort();
    if (!expected.length || JSON.stringify(files) !== JSON.stringify(expected)) throw new Error('Unexpected release bundle contents');
    return sha256(JSON.stringify(files.map((file) => {
        const path = join(directory, file);
        if (!lstatSync(path).isFile()) throw new Error(`Invalid release file: ${file}`);
        return [file, sha256(readFileSync(path))];
    })));
}

export function verifyBundle(directory, manifests, expected) {
    if (!expected || bundleDigest(directory, manifests) !== expected) throw new Error('Release bundle digest mismatch');
}
