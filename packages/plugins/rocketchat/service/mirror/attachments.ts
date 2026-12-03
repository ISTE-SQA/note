import type { BlobSafety, Container } from "@note/protocol";
import { sniffImage, type ChatPicture } from "../../src/lib/pictures.js";
import { doing } from "../heap-watch.js";
import type { ChatAttachment, ChatMessage, ChatSource } from "../source.js";
import { sourceDates } from "./messages.js";
import { textAt, type MirrorIo } from "./platform.js";

/**
 * What a message carries besides its words, fetched once and filed under it: the file it was sent with,
 * and the pictures it shows from a URL (`../src/lib/pictures.ts`).
 *
 * A module of its own because both are a download from somebody else's server and an upload to ours,
 * with the same safety rule, and neither decides anything about the message itself.
 */

/** A picture's host, for a log line: the rest of its address can be somebody's token. */
function hostOf(url: string): string {
    try {
        return new URL(url).host || "the chat server";
    } catch {
        return "an address that does not parse";
    }
}

/**
 * The pictures a message shows from a URL, fetched once and filed under it like an upload
 * (`../src/lib/pictures.ts` says why the browser does not fetch them itself).
 *
 * `remoteUrl` on the file is what makes this safe to run again: a picture already filed is not
 * asked for a second time, which `existing` checks for a message that may have some. One that
 * cannot be fetched — gone, too heavy, not a picture — is left out and logged; the message keeps
 * its address, which the transcript draws as a link.
 */
export async function attachPictures(
    io: MirrorIo,
    source: ChatSource,
    container: Container,
    message: ChatMessage,
    safety: BlobSafety,
    existing: boolean
): Promise<void> {
    const pictures = message.pictures ?? [];
    if (pictures.length === 0 || !source.fetchPicture) {
        return;
    }
    const filed = new Set<string>();
    if (existing) {
        for await (const child of io.client.iterateChildren(container.id)) {
            const remote = textAt(child, "remoteUrl");
            if (child.type === "file" && remote) {
                filed.add(remote);
            }
        }
    }
    for (const picture of pictures) {
        if (filed.has(picture.url)) {
            continue;
        }
        try {
            doing(`fetching a picture for message ${message.id} from ${hostOf(picture.url)}`);
            const fetched = await source.fetchPicture(picture.url);
            if (!fetched) {
                io.logger.warn(`a picture in message ${message.id} could not be kept (${picture.url})`);
                continue;
            }
            await filePicture(io, container, message, picture, fetched, safety);
            filed.add(picture.url);
        } catch (error) {
            // One picture that will not load is one picture; the message and the rest of the room
            // are worth more than it, and a dead GIF link from last year is the ordinary case.
            io.logger.warn(`could not fetch a picture for message ${message.id}`, error);
        }
    }
}

/**
 * One fetched picture filed under its message: the file container (titled by the picture, dated
 * by the message), its blob uploaded with `safety`, then its config naming the blob and the URL.
 */
async function filePicture(
    io: MirrorIo,
    container: Container,
    message: ChatMessage,
    picture: ChatPicture,
    fetched: ChatAttachment,
    safety: BlobSafety
): Promise<void> {
    const size = sniffImage(fetched.content);
    const file = await io.client.createContainer({
        type: "file",
        parentId: container.id,
        title: picture.title || fetched.filename,
        ...sourceDates(message)
    });
    const blob = await io.client.uploadBlob(file.id, fetched.content, {
        contentType: fetched.contentType,
        safety
    });
    await io.client.updateContainer(file.id, {
        config: {
            blobId: blob.id,
            filename: fetched.filename,
            contentType: fetched.contentType,
            size: fetched.content.byteLength,
            ...(size?.width && size.height ? { width: size.width, height: size.height } : {}),
            remoteUrl: picture.url
        }
    });
}

/** The file a message carried, fetched and filed under it. */
export async function attachFile(
    io: MirrorIo,
    source: ChatSource,
    container: Container,
    message: ChatMessage,
    safety: BlobSafety
): Promise<void> {
    if (!message.file) {
        return;
    }
    // Files above all are worth keeping: RocketChat's retention deletes uploads, so the copy that
    // matters is this one. A file the server has already dropped simply does not arrive, and the message
    // stays — which is the honest record of what happened.
    const attachment = await source.fetchFile(message.file);
    if (!attachment) {
        io.logger.warn(`${message.file.name} is no longer on the server`);
        return;
    }
    const file = await io.client.createContainer({
        type: "file",
        parentId: container.id,
        title: attachment.filename,
        // A file is as old as the message it arrived in. Without this a folder of mirrored chat
        // sorted by date is in order and every attachment in it is dated the day of the import.
        ...sourceDates(message)
    });
    const blob = await io.client.uploadBlob(file.id, attachment.content, {
        contentType: attachment.contentType,
        safety
    });
    await io.client.updateContainer(file.id, {
        config: {
            blobId: blob.id,
            filename: attachment.filename,
            contentType: attachment.contentType,
            size: attachment.content.byteLength
        }
    });
}
