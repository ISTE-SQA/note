/** Two fingers on a touch screen: the point between them, and how far apart they are. */
export interface Fingers {
    x: number;
    y: number;
    distance: number;
}

/** The two fingers of a touch event, or `undefined` unless exactly two are down. */
export function fingers(event: TouchEvent): Fingers | undefined {
    const [a, b] = [event.touches[0], event.touches[1]];
    if (!a || !b || event.touches.length !== 2) {
        return undefined;
    }
    return {
        x: (a.clientX + b.clientX) / 2,
        y: (a.clientY + b.clientY) / 2,
        distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    };
}
