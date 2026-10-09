/**
 * What a video is, measured in this browser while the file is in hand: its size, and a still to stand
 * in for it until it plays.
 *
 * The same moment `imageSize` measures a picture at, for the same reason — it is the one time the
 * bytes are here without a round trip — plus one thing a picture does not need. A `<video>` has
 * nothing to show until it has fetched and decoded part of the file, an Android WebView draws a grey
 * play button where the first frame should be, and an export has no cookie to fetch the file with at
 * all. A still kept beside the video answers all three (`FileConfig.posterBlobId`).
 *
 * Measured by the browser's own player rather than by parsing the container, because "can this
 * browser play it" is the question that decides what the viewer draws, and only the player can
 * answer it. A file it cannot decode — HEVC from a phone in a browser without the codec — measures as
 * nothing, uploads anyway, and is drawn as a file with a download, which is all anybody can do with it
 * here.
 */

export interface VideoFacts {
    width: number;
    height: number;
    /** A JPEG of one frame, at most {@link posterLongEdge} on its longer side. */
    poster?: Blob;
}

/** Wide enough for a page and a phone held sideways, small enough to be a few dozen kilobytes. */
export const posterLongEdge = 1280;

/** How long a step of the measuring may take before the upload stops waiting for it. */
const stepTimeoutMs = 8000;

/**
 * The moment the still is taken at.
 *
 * Not the very first frame, which is black in most videos that fade in and in every screen recording
 * that starts on a click — a tenth of the way in, and never more than a second, so a long film's still
 * is still from its opening shot. A stream with no known length (`Infinity`, a recording a browser
 * wrote without a duration) can only be taken at its start.
 */
export function posterTime(duration: number): number {
    if (!Number.isFinite(duration) || duration <= 0) {
        return 0;
    }
    return Math.min(1, duration / 10);
}

/** The still's size: the video's own, scaled down so its longer side is at most `longEdge`. */
export function posterSize(
    width: number,
    height: number,
    longEdge = posterLongEdge
): { width: number; height: number } {
    const scale = Math.min(1, longEdge / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Resolves on `event`, rejects on the element's `error` or after `ms`. */
function next(video: HTMLVideoElement, event: string, ms = stepTimeoutMs): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(`no ${event} after ${ms} ms`)), ms);
        const done = (): void => finish();
        const failed = (): void => finish(new Error(video.error?.message || "this browser cannot read the video"));
        function finish(error?: Error): void {
            clearTimeout(timer);
            video.removeEventListener(event, done);
            video.removeEventListener("error", failed);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        }
        video.addEventListener(event, done);
        video.addEventListener("error", failed);
    });
}

/**
 * The size of a video and a still from it, or `undefined` when this browser cannot read it.
 *
 * Never throws: a failure to measure is not a failure to upload. A video that measures but cannot be
 * drawn to a canvas still has its size, which is what keeps the page from jumping when it arrives.
 */
export async function videoFacts(file: Blob): Promise<VideoFacts | undefined> {
    if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
        return undefined;
    }
    const source = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    try {
        const metadata = next(video, "loadedmetadata");
        video.src = source;
        await metadata;
        const { videoWidth: width, videoHeight: height } = video;
        if (!(width > 0 && height > 0)) {
            return undefined;
        }
        return { width, height, ...(await still(video, width, height)) };
    } catch {
        return undefined;
    } finally {
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(source);
    }
}

async function still(video: HTMLVideoElement, width: number, height: number): Promise<{ poster?: Blob }> {
    try {
        // Wanting the frame *at* the time, not merely the time: `seeked` fires once the frame there
        // is decoded, and drawing before it paints whatever was there before, which is nothing.
        const seeked = next(video, "seeked");
        video.currentTime = posterTime(video.duration);
        await seeked;
        const size = posterSize(width, height);
        const canvas = document.createElement("canvas");
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext("2d");
        if (!context) {
            return {};
        }
        context.drawImage(video, 0, 0, size.width, size.height);
        const poster = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
        return poster && poster.size > 0 ? { poster } : {};
    } catch {
        return {};
    }
}
