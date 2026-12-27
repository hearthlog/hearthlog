import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Identifies the Swift code of the Mac app. A site and the app built from the same `@hearthlog/native` agree on it, so
 * the site can tell when the app is older than the code it ships with, whatever the version numbers say.
 */
export function macShellRevision(swiftDirectory: string): string {
	const hash = createHash('sha256');
	for (const folder of ['Shared', 'macOS']) {
		const names = readdirSync(join(swiftDirectory, folder)).filter((name) => name.endsWith('.swift')).sort();
		for (const name of names) hash.update(`${folder}/${name}\0`).update(readFileSync(join(swiftDirectory, folder, name))).update('\0');
	}
	return hash.digest('hex').slice(0, 12);
}

/** The revision of the `@hearthlog/native` this site installs; null without one. */
export function installedMacShellRevision(root = process.cwd()): string | null {
	try {
		const manifest = createRequire(join(root, 'package.json')).resolve('@hearthlog/native/package.json');
		return macShellRevision(join(dirname(manifest), 'swift'));
	} catch {
		return null;
	}
}
