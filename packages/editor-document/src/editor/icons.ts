/**
 * The icons this editor draws, as lucide's own path data.
 *
 * Drawn by hand rather than imported: this package is the editor core — used by the shell, by the
 * render service and by plugins — and it has no icon dependency. A handful of buttons is not a reason
 * to give it one, and the geometry is lucide's at its published 24×24, so a button here matches every
 * other icon in the product without either side knowing about the other.
 */
export const iconPaths = {
    // Lucide draws a sheet as a `<rect rx="2">`; the same shape as a path, so one loop builds any of these.
    copy: [
        "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z",
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
    ],
    check: ["M20 6 9 17l-5-5"],
    x: ["M18 6 6 18", "m6 6 12 12"],
    bold: ["M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8"],
    italic: ["M19 4h-9", "M14 20H5", "m15 4-4 16"],
    strikethrough: ["M16 4H9a3 3 0 0 0-2.83 4", "M14 12a4 4 0 0 1 0 8H6", "M4 12h16"],
    code: ["m18 16 4-4-4-4", "m6 8-4 4 4 4"],
    link: [
        "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
        "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    ],
    scissors: [
        "M20 4 8.12 15.88",
        "M14.47 14.48 20 20",
        "M8.12 8.12 12 12",
        "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
        "M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z"
    ],
    clipboard: [
        "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
        "M15 2H9a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1z"
    ],
    // Lucide's three dots are filled circles rather than strokes; at `stroke-width: 2` a zero-length
    // stroked path with a round cap draws the same dot, which keeps every icon here one shape family.
    ellipsis: ["M12 12h.01", "M19 12h.01", "M5 12h.01"],
    /** Lucide `square-pen`, drawn the short way — the same two strokes the chat composer's banner uses. */
    pencil: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"],
    /** Lucide `message-square`: a reply, a thread, a conversation. */
    message: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
    /** Lucide `quote`: two pairs of marks, which is what quoting looks like everywhere. */
    quote: [
        "M10 11H6.5A2.5 2.5 0 0 1 4 8.5v-.5A3 3 0 0 1 7 5M10 11v2a5 5 0 0 1-5 5",
        "M20 11h-3.5A2.5 2.5 0 0 1 14 8.5v-.5a3 3 0 0 1 3-3M20 11v2a5 5 0 0 1-5 5"
    ],
    "move-horizontal": ["m18 8 4 4-4 4", "M2 12h20", "m6 8-4 4 4 4"],
    trash: ["M3 6h18", "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"]
} as const;

export type IconName = keyof typeof iconPaths;

/** Builds one icon as an `<svg>`, at whatever size the button's `em` resolves to. */
export function iconSvg(icon: IconName): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const definition of iconPaths[icon]) {
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", definition);
        svg.appendChild(path);
    }
    return svg;
}

/** Puts an icon in a button, with the label a screen reader gets in place of it. */
export function showIcon(button: HTMLElement, icon: IconName, label: string): void {
    button.replaceChildren(iconSvg(icon));
    button.setAttribute("aria-label", label);
}
