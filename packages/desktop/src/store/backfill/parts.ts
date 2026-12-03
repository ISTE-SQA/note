import { url } from "@note/protocol";
import type { BackfillOptions, WalkedContainer } from "../backfill.js";
import { parse, type WalkPass, type WalkRequests } from "./requests.js";

/**
 * What a chunk of containers is made of, copied in batches (ADR 0132).
 *
 * The walk in `backfill.ts` decides *which* containers to copy — the first copy, the change feed, a
 * share that appeared. This is the other half, the same whichever way they were found: a chunk's
 * rows, its children, its text projections, its blobs and their bytes, and its documents, each written into
 * the copy under the **per-container** URLs the shell asks with, or applied into the local peer.
 */

/** A page of children, as `GET /api/containers/:id/children` answers it. */
interface ContainerPage {
    items: WalkedContainer[];
    nextCursor: string | null;
}

/** A blob a container references, from `GET /api/containers/:id/blobs`. */
interface BlobRow {
    id: string;
    size?: number;
}

/**
 * How many requests are in flight at once.
 *
 * Raised from six with the budget: over a tunnel or a VPN — which is how a desktop app usually
 * reaches its instance — the round trip, not the rate limit, is what decides throughput, and the only
 * answer to a round trip is to have more than one in the air. Twelve containers in flight is still
 * modest against a server that answers 800 reads a second at six.
 */
const concurrency = 12;

/**
 * How many children are asked for at a time.
 *
 * The same number the shell's sidebar asks with, and that is the whole point: the copy is keyed by
 * `pathname + search` (ADR 0041), so a walk that pages by 200 and a shell that asks for 500 fill and
 * read two different rows. Both now go through `url("containerChildren", …)`, which is the one place
 * the string is assembled — see ADR 0107.
 */
const pageSize = 200;

/**
 * Copies the parts of a chunk of containers into the copy and the peer, through the walk's own
 * requests and into the pass's progress.
 */
export class ContainerParts {
    /** Whether this pass has already said out loud that the server will not give it documents. */
    private saidRefused = false;

    constructor(
        private readonly options: BackfillOptions,
        private readonly requests: WalkRequests,
        private readonly pass: WalkPass
    ) {}

    /** A new pass has started: the refusal it has not yet said is said again, once. */
    newPass(): void {
        this.saidRefused = false;
    }

    /**
     * Everything a chunk of containers is made of, in parallel.
     *
     * The four requests behind a chunk — its text projections, its blob listings, and a snapshot
     * batch for each kind of document — are independent of one another, and they were awaited one
     * after the next. Measured against the development instance's admin account (10,111 containers,
     * chunks of 100): 5.3s of texts, 0.5s of blob listings, 2.7s of content snapshots and 0.5s of
     * tree snapshots, which in sequence is 8.9 seconds per thousand containers — **112 a second**,
     * exactly the rate that was reported as too slow. In parallel the same thousand is 3.5s, and
     * with `bodyConcurrency` (backfill.ts) chunks of them in flight the whole copy runs at about **760 a
     * second**, at which point the server is the limit rather than this.
     */
    async bodies(chunk: WalkedContainer[]): Promise<void> {
        const ids = chunk.map((container) => container.id);
        await Promise.all([this.texts(ids), this.blobs(ids), this.documents(chunk)]);
    }

    /**
     * The text projections for a chunk, written under the URL each container's own route has.
     *
     * Freshness is decided **before** asking, per container, so the resumption story {@link WalkRequests.fetch}
     * gives a single body survives batching: a pass that stopped half way still skips what the copy
     * holds, and only the ids that actually need fetching go into the request.
     */
    async texts(ids: string[]): Promise<void> {
        const wanted = ids.filter((id) => !this.requests.isFresh(url("containerText", { id })));
        if (wanted.length === 0) {
            return;
        }
        const answer = await this.requests.batch<{ items: ({ id: string } & Record<string, unknown>)[] }>(
            url("containerTexts", { ids: wanted.join(",") })
        );
        for (const item of answer?.items ?? []) {
            const { id, ...text } = item;
            this.options.keep(url("containerText", { id }), "application/json", Buffer.from(JSON.stringify(text)));
        }
    }

    /**
     * The blobs a chunk of containers reference, and then their bytes.
     *
     * **The fallback rather than the path, since ADR 0103.** Files ride the socket now, pushed with
     * the rows they belong to and fetched a few at a time; this is what fills a copy against a server
     * too old to push them, and against a machine that has not had a socket up long enough. It costs
     * nothing when the socket did the work — {@link WalkRequests.fetch} skips what the copy already holds and is
     * still fresh — so the two do not race, they cover for each other.
     *
     * The **listing** batches and the bytes cannot: a blob body is the thing itself, asked for by the
     * same URL the shell builds (`lib/blobs.ts`), `containerId` and all — the store is keyed by path
     * *and* query, so a copy fetched under any other URL is a row nothing will read. Almost every
     * container references none, which is exactly why asking one at a time was waste.
     */
    async blobs(ids: string[]): Promise<void> {
        const wanted = ids.filter((id) => !this.requests.isFresh(url("containerBlobs", { id })));
        const listings = new Map<string, BlobRow[]>();
        for (const id of ids) {
            const held = wanted.includes(id) ? undefined : this.options.held(url("containerBlobs", { id }));
            if (held) {
                listings.set(id, parse<BlobRow[]>(held.body) ?? []);
            }
        }
        if (wanted.length > 0) {
            const answer = await this.requests.batch<{ items: { id: string; blobs: BlobRow[] }[] }>(
                url("containerBlobsBatch", { ids: wanted.join(",") })
            );
            for (const item of answer?.items ?? []) {
                this.options.keep(
                    url("containerBlobs", { id: item.id }),
                    "application/json",
                    Buffer.from(JSON.stringify(item.blobs))
                );
                listings.set(item.id, item.blobs);
            }
        }
        /*
         * The bytes, {@link concurrency} at a time.
         *
         * This is the one place the chunk being a hundred containers rather than twelve would have
         * made things *worse*: twelve containers' blobs used to be fetched in parallel, and a plain
         * loop over the chunk would serialise every byte of a folder full of files behind the one
         * before it. So the parallelism moves here, where it is now the only thing that needs it.
         */
        const bytes = [...listings].flatMap(([id, rows]) => rows.map((blob) => ({ id, blob })));
        for (let at = 0; at < bytes.length && !this.pass.cancelled(); at += concurrency) {
            await Promise.all(
                bytes.slice(at, at + concurrency).map(async ({ id, blob }) => {
                    const answer = await this.requests.fetch(url("blobContent", { id: blob.id }, { containerId: id }));
                    if (answer) {
                        // Added to the count as it stands *now*, never to one read before the await:
                        // a dozen of these run at once and every one of them would then write back a
                        // total that predates the other eleven.
                        this.pass.report({
                            ...this.pass.progress(),
                            bytes: this.pass.progress().bytes + answer.body.length
                        });
                    }
                    /*
                     * And what the bytes are a copy *of*, which is a separate route and was never
                     * walked. An attachment card asks this to draw a mirrored file as the container it
                     * came from, so with no server every card in a mail became "Request failed with
                     * 503" — on a machine that had just finished copying the mail, the blob and the
                     * container it names. Small (one id or `null`), asked with `lib/blobs.ts`'s URL.
                     */
                    await this.requests.fetch(url("blobSource", { id: blob.id }, { containerId: id }));
                })
            );
        }
    }

    /**
     * The rows a listing already carried, kept under the URLs a client would ask for them by.
     *
     * `/api/containers/:id` answers with `containerSchema` and a listing's items *are*
     * `containerSchema`, so this is the platform's own answer for that container — delivered in
     * somebody else's response. It is a quarter of the walk's requests, not made.
     */
    rows(containers: WalkedContainer[]): void {
        for (const container of containers) {
            const path = url("container", { id: container.id });
            const body = Buffer.from(JSON.stringify(container));
            /*
             * Written whenever it has **changed**, not only when it is absent.
             *
             * This was `if (held) continue`, which is the right instinct — a write costs a seal and
             * a row rewrite — applied to the wrong question. The listing above is fetched afresh
             * every pass, so the bytes in hand are the server's current answer for this container;
             * skipping on "we have something" meant a container renamed, retyped or moved on
             * another machine kept its old row here for as long as the copy lived, and offline the
             * sidebar drew the old title. Comparing costs nothing extra: `held` is already being
             * called, and it is the unseal that is expensive.
             */
            const held = this.options.held(path);
            if (held?.body.equals(body)) {
                continue;
            }
            this.options.keep(path, "application/json", body);
        }
    }

    /**
     * A page of children for every parent in the chunk, and the rest of the pages for the few that
     * have them.
     *
     * **Always the server, never the copy first**, which is the rule {@link WalkRequests.listing} exists to state:
     * a listing read out of the copy makes the walk blind to anything created elsewhere since, so the
     * frontier of the tree stops moving and the pass reports `done` with a full bar. The copy is still
     * the *fallback* when the batch does not land, per parent, for the same reason it is there for a
     * single listing — a pass that loses the network half way keeps walking.
     *
     * `limit` is the shell's page size, so the pages this writes are the rows the sidebar reads
     * (ADR 0041, 0107). A parent with more children than fit is paged individually afterwards: that
     * is the long tail, and it is short.
     */
    async children(parents: string[]): Promise<WalkedContainer[]> {
        const all: WalkedContainer[] = [];
        const answer = await this.requests.batch<{ items: ({ id: string } & ContainerPage)[] }>(
            url("containerChildrenBatch", { parents: parents.join(","), limit: pageSize })
        );
        const pages = new Map((answer?.items ?? []).map((item) => [item.id, item]));
        for (const id of parents) {
            if (this.pass.cancelled()) {
                return all;
            }
            const first = pages.get(id);
            if (!first) {
                // The batch did not carry this parent. Either the server left it out — deleted, or an
                // ACL that does not reach here, which is an answer — or the request never landed, in
                // which case the copy stands in exactly as it does for a single listing.
                const held = answer
                    ? undefined
                    : parse<ContainerPage>(
                          this.options.held(url("containerChildren", { id }, { limit: pageSize }))?.body ??
                              Buffer.alloc(0)
                      );
                all.push(...(held?.items ?? []));
                continue;
            }
            const page = { items: first.items, nextCursor: first.nextCursor };
            this.options.keep(
                url("containerChildren", { id }, { limit: pageSize }),
                "application/json",
                Buffer.from(JSON.stringify(page))
            );
            all.push(...page.items);
            if (page.nextCursor) {
                all.push(...(await this.remainingChildren(id, page.nextCursor)));
            }
        }
        return all;
    }

    /**
     * The pages after the first, for a parent wide enough to have them.
     *
     * One request each, and that is right: a parent with more than {@link pageSize} children is rare,
     * and batching *cursors* across parents would make an answer's size depend on which parents
     * happened to be asked together — the property the batch route exists to remove.
     */
    private async remainingChildren(id: string, from: string): Promise<WalkedContainer[]> {
        const all: WalkedContainer[] = [];
        let after: string | undefined = from;
        // Every page, which is the half of "Everything" the cache cannot get by being used: a page
        // nobody has ever scrolled to is a page nothing has ever fetched.
        for (let guard = 0; guard < 1000 && !this.pass.cancelled(); guard += 1) {
            const page: ContainerPage | undefined = await this.requests.listing<ContainerPage>(
                url("containerChildren", { id }, { limit: pageSize, after })
            );
            if (!page) {
                return all;
            }
            all.push(...page.items);
            if (!page.nextCursor) {
                return all;
            }
            after = page.nextCursor;
        }
        return all;
    }

    /**
     * The documents a chunk of containers has, into the peer rather than into the cache.
     *
     * Both kinds: `content` is what a type's own view renders and `tree` is the hierarchy a directory
     * holds. A container the server says is a leaf has no tree document, so it is not asked for.
     *
     * **A document this peer already holds is not asked for again** (ADR 0103), and that one filter is
     * most of what a pass used to cost. Measured on the development instance: 54,812 live containers,
     * of which **563** have a document at all. Every pass asked for a snapshot of every one of them —
     * about eighty thousand requests, each answered by the server loading a Loro document out of
     * Postgres and exporting it — to find the handful that had anything in them. A container the peer
     * holds is now brought up to date by the change feed, which names the documents that actually
     * moved; a full pass still fetches everything the peer is *missing*, which is what makes a first
     * copy work and what repairs one that lost a document.
     *
     * The batch is where the first copy is won, because on a first copy the peer holds nothing and
     * that filter passes everything.
     */
    async documents(chunk: WalkedContainer[]): Promise<void> {
        const documents = this.options.documents;
        if (!documents) {
            return;
        }
        // Both kinds at once: they are two independent requests over the same chunk, and a
        // directory-heavy instance pays for both of them on every batch.
        await Promise.all(
            (["content", "tree"] as const).map(async (kind) => {
                const wanted: string[] = [];
                for (const container of chunk) {
                    if (kind === "tree" && container.hasChildren === false) {
                        continue;
                    }
                    if (documents.has(container.id, kind)) {
                        this.pass.report({ ...this.pass.progress(), skipped: this.pass.progress().skipped + 1 });
                        continue;
                    }
                    wanted.push(container.id);
                }
                await this.snapshots(wanted, kind);
            })
        );
    }

    /**
     * Snapshots for as many containers as the server will answer for at once.
     *
     * The route answers **what fits in its byte budget** and names the rest in `remaining`, so this
     * loops until the list is empty — a folder of long documents degrades towards one-per-request
     * rather than producing a body nothing can hold, which is the whole reason the budget is there.
     * `remaining` is not a refusal, and treating it as one would copy part of a workspace while
     * reporting that it had copied all of it.
     */
    async snapshots(ids: string[], kind: "content" | "tree"): Promise<void> {
        const documents = this.options.documents;
        let asking = ids;
        // Bounded for the same reason every loop here is: a server that answered `remaining` without
        // ever shortening it would otherwise spin for ever.
        for (let guard = 0; documents && asking.length > 0 && guard < 1000 && !this.pass.cancelled(); guard += 1) {
            const answer = await this.requests.request(
                url("containerCrdtBatch", { ids: asking.join(","), kind }),
                false
            );
            if (!answer) {
                return;
            }
            if (answer.status !== 200) {
                /*
                 * **Said out loud, once, rather than swallowed.**
                 *
                 * This was a bare `continue`, and it hid the whole bug: the route wanted a plugin
                 * service token, the walk carries the window's user bearer, and so every document
                 * request on the instance was answered `401 Invalid service token` while the pass
                 * reported itself finished. A copy that cannot fetch documents is a copy that opens
                 * blank, and that is worth a line in the log even though the walk carries on — the
                 * rows, listings and projections it is collecting are still worth having.
                 */
                if (!this.saidRefused) {
                    this.saidRefused = true;
                    this.options.log.warn(
                        { kind, status: answer.status },
                        "the server will not give this copy its documents; containers will open empty offline"
                    );
                }
                return;
            }
            const page = parse<{ items: { id: string; snapshot?: string }[]; remaining?: string[] }>(answer.body);
            if (!page) {
                return;
            }
            for (const item of page.items) {
                try {
                    // An empty snapshot is the ordinary answer for a container with no document of
                    // that kind, and applying nothing is not copying something.
                    if (item.snapshot && documents.apply(item.id, kind, Buffer.from(item.snapshot, "base64"))) {
                        this.pass.report({ ...this.pass.progress(), documents: this.pass.progress().documents + 1 });
                    }
                } catch (error) {
                    this.options.log.debug({ err: error, id: item.id, kind }, "a snapshot could not be applied");
                }
            }
            const remaining = page.remaining ?? [];
            // A server that hands back everything it was asked for has made no progress; stopping is
            // better than looping on it.
            if (remaining.length >= asking.length) {
                return;
            }
            asking = remaining;
        }
    }
}
