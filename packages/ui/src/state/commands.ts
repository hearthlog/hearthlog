import { derived, get, writable } from 'svelte/store';
import { workspaceReadiness } from './readiness.js';

export interface CommandAvailability {
    available: boolean;
    unavailableReason: string | null;
}

export const commandStorageError = writable<string | null>(null);

export const commandAvailability = derived([workspaceReadiness, commandStorageError], ([workspace, storageError]): CommandAvailability => ({
    available: workspace.ready && storageError === null,
    unavailableReason: storageError ?? (workspace.ready ? null : 'Wait for local data to open.'),
}));

export function runCommandAction(action: () => void): boolean {
    if (!get(commandAvailability).available) return false;
    action();
    return true;
}

export function commandActionsAvailable(): boolean {
    return get(commandAvailability).available;
}
