/** One of the section's pages, in RouteTabs' shape. */
export interface SectionTab {
    label: string;
    href: string;
    active: boolean;
    count?: number;
}

/**
 * The open section's pages, as the manifest lists them. The shell keeps this current; PageHeader draws it as the
 * page's navigation row on tablet and desktop, so every module shows its pages the same way and none draws its own.
 */
class SectionTabs {
    /** Accessible name of the row, for example "Stash pages". */
    label = $state('');
    tabs = $state.raw<readonly SectionTab[]>([]);
}

export const sectionTabs = new SectionTabs();
