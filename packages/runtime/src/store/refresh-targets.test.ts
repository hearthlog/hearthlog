import { describe, expect, it, vi } from 'vitest';

vi.mock('#generated/modules', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#generated/modules')>();
    const definition = (name: string, feature: string, table: string, eventPrefix?: string) => ({
        name, feature, table, displayName: name, fields: [], ...(eventPrefix ? { eventPrefix } : {}),
    });
    return {
        ...actual,
        MODULE_FEATURES: [
            { id: 'finance', module: 'org.test.finance', path: '/finance', label: 'Finance' },
            { id: 'notes', module: 'org.test.notes', path: '/notes', label: 'Notes' },
        ],
        MODULE_REFRESH_KEYS: ['app:transactions', 'app:budgets', 'app:notes'],
        MODULE_REFRESH_SCOPES: [
            { module: 'org.test.finance', keys: ['app:transactions', 'app:budgets'] },
            { module: 'org.test.notes', keys: ['app:notes'] },
        ],
        MODULE_ENTITY_DEFINITIONS: [
            { ...definition('budget', 'finance', 'budgets'), refreshKeys: ['app:budgets'] },
            definition('transaction', 'finance', 'transactions'),
            definition('note', 'notes', 'notes'),
            // A longer prefix that starts like another entity's must win.
            definition('note_tag', 'notes', 'note_tags', 'NOTE_TAG_'),
            definition('scene', 'stash', 'stash_scenes', 'STASH_SCENE_'),
        ],
    };
});

const { pagesAffectedBy, refreshTargetsFor, SYNC_INVALIDATION_TARGETS } = await import('./sync-invalidation.js');

const ANY_CHANGE = ['app:history', 'app:developer', 'app:entities', 'app:entity-types'];

describe('refreshTargetsFor', () => {
    it('refreshes only the owning module and the any-change core pages', () => {
        expect([...refreshTargetsFor(['TRANSACTION_CREATED'])].sort())
            .toEqual([...ANY_CHANGE, 'app:budgets', 'app:transactions'].sort());
        expect(refreshTargetsFor(['TRANSACTION_CREATED'])).not.toContain('app:notes');
        expect(refreshTargetsFor(['TRANSACTION_CREATED'])).not.toContain('app:calendar');
    });

    it('keeps unrelated readers within the same module cached', () => {
        const keys = refreshTargetsFor(['BUDGET_UPDATED']);
        expect(keys).toContain('app:budgets');
        expect(keys).not.toContain('app:transactions');
        const affected = pagesAffectedBy(keys);
        expect(affected('/finance', new Set(['app:transactions']))).toBe(false);
        expect(affected('/finance', new Set(['app:transactions', 'app:budgets']))).toBe(true);
        expect(affected('/finance')).toBe(true);
        expect(pagesAffectedBy(refreshTargetsFor('all'))('/finance', new Set(['app:transactions']))).toBe(true);
    });

    it('maps the core calendar to its own key', () => {
        expect(refreshTargetsFor(['CALENDAR_EVENT_ADDED'])).toContain('app:calendar');
        expect(refreshTargetsFor(['CALENDAR_EVENT_ADDED'])).not.toContain('app:transactions');
    });

    it('joins the keys of every type in a batch', () => {
        const keys = refreshTargetsFor(['NOTE_TAG_ADDED', 'TRANSACTION_UPDATED']);
        expect(keys).toEqual(expect.arrayContaining(['app:notes', 'app:transactions']));
    });

    it('gives an entity of a module this build does not include no page keys', () => {
        expect([...refreshTargetsFor(['STASH_SCENE_CREATED'])].sort()).toEqual([...ANY_CHANGE].sort());
    });

    it('refreshes everything for unknown types and for explicit full refreshes', () => {
        expect(refreshTargetsFor(['ENTITY_TYPE_DEFINED'])).toBe(SYNC_INVALIDATION_TARGETS);
        expect(refreshTargetsFor(['TRANSACTION_CREATED', 'SOMETHING_ELSE'])).toBe(SYNC_INVALIDATION_TARGETS);
        expect(refreshTargetsFor('all')).toBe(SYNC_INVALIDATION_TARGETS);
    });
});

describe('pagesAffectedBy', () => {
    it('ties a module page to its own module keys only', () => {
        const affected = pagesAffectedBy(refreshTargetsFor(['NOTE_ADDED']));
        expect(affected('/notes')).toBe(true);
        expect(affected('/notes/123?tab=tags')).toBe(true);
        expect(affected('/finance')).toBe(false);
        expect(affected('/finance/accounts')).toBe(false);
    });

    it('treats core and unknown pages as affected by any change', () => {
        const affected = pagesAffectedBy(refreshTargetsFor(['NOTE_ADDED']));
        expect(affected('/calendar')).toBe(true);
        expect(affected('/entities/note')).toBe(true);
        expect(affected('/somewhere-else')).toBe(true);
    });

    it('does not take a path that only starts like a module path for that module', () => {
        expect(pagesAffectedBy(['app:notes'])('/notesbook')).toBe(true);
        expect(pagesAffectedBy(['app:transactions'])('/notesbook')).toBe(true);
        expect(pagesAffectedBy(['app:transactions'])('/notes')).toBe(false);
    });
});
