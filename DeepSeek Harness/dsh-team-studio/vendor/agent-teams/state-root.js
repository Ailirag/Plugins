import { isAbsolute, join, normalize } from 'node:path';
/**
 * Resolve explicitly configured team storage using native platform path rules.
 * Relative inputs retain upstream join behavior, including relative workspaces.
 * An absolute stateDir is trusted Host configuration and need not be in workspace.
 *
 * This is lexical resolution, NOT a security boundary: the Host factory must
 * canonicalize/own protected storage and scoped tools must deny its native paths.
 * No cwd, profile location, or default state directory is inferred here.
 */
export function resolveTeamStateRoot(workspace, stateDir) {
    for (const [name, value] of [['workspace', workspace], ['stateDir', stateDir]]) {
        if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
            throw new TypeError(`${name} must be a nonempty path without NUL bytes`);
        }
    }
    return isAbsolute(stateDir) ? normalize(stateDir) : join(workspace, stateDir);
}
