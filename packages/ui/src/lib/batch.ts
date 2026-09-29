/**
 * One request for the ids a screen asks for in the same tick.
 *
 * The shape a search result list needs (ADR 0059): every row is mounted independently — a plugin row
 * is its own Vue application in its own shadow root — so twenty rows ask for twenty containers, one at
 * a time, with nothing between them to notice that they are the same screen. This is what notices.
 *
 * A microtask rather than a timer, and that is the whole of the design: everything mounted in one tick
 * has queued by the time the microtask runs, and nothing that has to wait waits longer than the render
 * it is part of. A `setTimeout` would batch more and make every list flash its rows in twice.
 *
 * Answers are kept, so a row that re-renders — the panel re-sorting, a hit arriving above it — costs
 * nothing. An id the fetch left out is remembered as absent for the same reason: a container this
 * person may not read will not become readable while the list is on screen, and asking again per
 * render would be a request per frame for something that is not there.
 */
export function batchLoader<T>(
    fetch: (ids: string[]) => Promise<Map<string, T>>
): (id: string) => Promise<T | undefined> {
    const known = new Map<string, T | undefined>();
    let queue: string[] = [];
    let waiting: { resolve: () => void }[] = [];
    let scheduled = false;

    async function run(): Promise<void> {
        const ids = queue.filter((id) => !known.has(id));
        const wake = waiting;
        queue = [];
        waiting = [];
        scheduled = false;
        if (ids.length > 0) {
            try {
                const found = await fetch([...new Set(ids)]);
                for (const id of ids) {
                    known.set(id, found.get(id));
                }
            } catch {
                // The whole batch failed — the network, or a caller that is going away. Nothing is
                // remembered, so the next render asks again; a row that has no answer draws what it
                // has, which for a search hit is a title and a snippet.
            }
        }
        for (const one of wake) {
            one.resolve();
        }
    }

    return async (id: string): Promise<T | undefined> => {
        if (known.has(id)) {
            return known.get(id);
        }
        queue.push(id);
        await new Promise<void>((resolve) => {
            waiting.push({ resolve });
            if (!scheduled) {
                scheduled = true;
                queueMicrotask(() => void run());
            }
        });
        return known.get(id);
    };
}
