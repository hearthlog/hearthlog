/** How long a launch waits for the deployed page before it opens the saved one. */
export const LAUNCH_WAIT_MS = 1_000;

/**
 * The installed app always starts at `/`, which the precache would answer with the version saved last time. Ask for
 * the deployed page first, so the first launch after a deployment already runs it. Anything but the app's own page (an
 * Access login redirect, an error) opens the saved copy, as being offline does: the app then works from local data and
 * asks for the sign-in itself.
 */
export async function launchPage(
    fetchPage: () => Promise<Response>,
    savedPage: () => Promise<Response>,
    waitMs = LAUNCH_WAIT_MS,
): Promise<Response> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deployed = fetchPage().then((response) => (isAppPage(response) ? response : null), () => null);
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    const response = await Promise.race([deployed, late]);
    clearTimeout(timer);
    return response ?? savedPage();
}

/** Only the plain start page: an address with a query, such as the one that renews a session, keeps its own route. */
export function isLaunch(request: Pick<Request, 'mode'>, url: URL): boolean {
    return request.mode === 'navigate' && url.pathname === '/' && url.search === '';
}

function isAppPage(response: Response): boolean {
    return response.ok
        && !response.redirected
        && (response.headers.get('Content-Type')?.toLowerCase().includes('text/html') ?? false);
}
