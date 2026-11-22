import { parseRange } from "@note/compression";

/**
 * A kept file, answered for the part of it that was asked for.
 *
 * The server has always passed `Range` through to the store (ADR 0005), and a media element depends
 * on it: Chromium asks a `<video>` for `bytes=0-` and then for wherever the person dragged the
 * playhead, and an MP4 whose index sits at the end of the file is asked for its last few hundred
 * kilobytes before it can show a single frame. Answered with the whole file and a 200, a video plays
 * from the start and **cannot be seeked** past what has arrived — and the Android WebView, which is
 * the same Chromium, is no different.
 *
 * The copy answered every file that way, because it kept a status, a type and the bytes and replayed
 * exactly those. Which is the whole file for every video this machine holds — a file somebody just
 * attached, before it has reached the server, and every one of them offline.
 *
 * The parse is `@note/compression`'s, which is the one the server uses to slice a compressed object,
 * so the two sides agree about what a header means. What it will not interpret — a list of ranges,
 * a unit that is not bytes — gets the whole file and a 200, which a server is always allowed to answer.
 * A range that starts past the end is the one case that is neither: the honest answer to it is 416,
 * and a player that asked for it is told so rather than handed a file it already has.
 */
export interface RangedAnswer {
    status: 200 | 206 | 416;
    headers: Record<string, string>;
    body: Buffer;
}

/**
 * The answer to a `Range` request over bytes this process holds: the whole body as a 200 when
 * there is no range or one it does not take, the slice as a 206, and a 416 for one past the end.
 */
export function answerRange(body: Buffer, header: string | undefined): RangedAnswer {
    const whole: RangedAnswer = {
        status: 200,
        headers: { "accept-ranges": "bytes", "content-length": String(body.length) },
        body
    };
    if (!header) {
        return whole;
    }
    const wanted = parseRange(header, body.length);
    if (!wanted) {
        const start = /^bytes=(\d+)-\d*$/.exec(header.trim())?.[1];
        if (start !== undefined && Number(start) >= body.length) {
            return {
                status: 416,
                headers: { "accept-ranges": "bytes", "content-range": `bytes */${body.length}` },
                body: Buffer.alloc(0)
            };
        }
        return whole;
    }
    const slice = body.subarray(wanted.start, wanted.end + 1);
    return {
        status: 206,
        headers: {
            "accept-ranges": "bytes",
            "content-range": `bytes ${wanted.start}-${wanted.end}/${body.length}`,
            "content-length": String(slice.length)
        },
        body: slice
    };
}
