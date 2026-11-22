/**
 * A response body read to the end, or **not at all** past `limit` bytes: the read is incremental, and
 * the first chunk that takes the total over the bound cancels the stream and answers `undefined`.
 *
 * For the downloads a service makes on somebody's word — a wiki's file, a chat upload, a paper's PDF.
 * `content-length` is a claim by the far end, and a body that streams for ever is a plugin service
 * that stops answering; counting the bytes as they arrive is the only bound that holds.
 */
export async function readUpTo(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    limit: number
): Promise<Uint8Array | undefined> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        total += value.byteLength;
        if (total > limit) {
            // best-effort: nobody reads the rest of this body, and a stream already broken is as good
            await reader.cancel().catch(() => undefined);
            return undefined;
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
    }
    return bytes;
}
