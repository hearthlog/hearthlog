/** Virtualizer scrollTop depends on estimated sizes. Remember a rendered block and its inset instead. */
export interface ReadingPosition {
    key: string;
    at: string;
    inset: number;
}

interface Reader {
    read(): ReadingPosition | undefined;
    restore(position: ReadingPosition): void;
}

const readers = new WeakMap<HTMLElement, Reader>();

export function registerReader(element: HTMLElement, reader: Reader): () => void {
    readers.set(element, reader);
    return () => { readers.delete(element); };
}

export function visibleReader(main: HTMLElement): Reader | undefined {
    for (const element of main.querySelectorAll<HTMLElement>('[data-endless-reader]')) {
        if (element.clientHeight && readers.has(element)) return readers.get(element);
    }
}
