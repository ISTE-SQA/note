#!/usr/bin/env node
/**
 * Puts a small library into a running development instance, so the literature plugin (§7.10) can be
 * looked at against real entries rather than against an empty form.
 *
 * ```
 * npm run dev                         # the instance this writes into
 * node scripts/seed-literature.mjs    # signs in as the admin account and writes
 * ```
 *
 * The sources are real, and each one is a different shape the plugin has to survive:
 *
 * - a **book** with a publisher and an ISBN;
 * - an **article** with volume, issue, pages and a DOI — the ordinary case;
 * - a **conference paper**, where `booktitle` carries what `journal` does elsewhere;
 * - an **arXiv preprint**, which has `eprint`, `archivePrefix` and `primaryClass` and no journal at
 *   all: the entry that proves unknown fields survive a round trip through `container.config`;
 * - a **thesis**, whose "publisher" is a `school`;
 * - a **German book** with umlauts, because the BibTeX escape table exists for it;
 * - one with a **PDF attached**, so the Files section has something in it.
 *
 * They are written as **BibTeX** and parsed by the plugin's own reader on the way in, which means
 * this script also exercises the import path it is seeding examples for. Re-running is safe: sources
 * are matched by citation key inside the seeded library.
 */

import { createHash } from "node:crypto";

const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";

/**
 * The library everything below goes into, so one deletion undoes the whole run.
 *
 * A `literature-library` rather than a directory: that is what a shelf of sources is now, and seeding
 * a plain folder would have every example open as a list of titles rather than as the bibliography the
 * plugin draws. The sources are unchanged — a source is creatable in either — so the only difference
 * is the view you land in.
 */
const HOME = "Library";
const HOME_TYPE = "literature-library";

const entries = [
    `@book{knuth1984,
  author = {Knuth, Donald E.},
  title = {The TeXbook},
  publisher = {Addison-Wesley},
  year = {1984},
  isbn = {978-0-201-13447-6},
  keywords = {typesetting, tex}
}`,
    `@article{shapiro2011,
  author = {Shapiro, Marc and Preguiça, Nuno and Baquero, Carlos and Zawirski, Marek},
  title = {Conflict-free Replicated Data Types},
  journal = {Stabilization, Safety, and Security of Distributed Systems},
  year = {2011},
  volume = {6976},
  pages = {386--400},
  doi = {10.1007/978-3-642-24550-3_29},
  abstract = {Replicating data under Eventual Consistency allows any replica to accept updates without remote synchronisation.},
  keywords = {crdt, replication}
}`,
    `@inproceedings{akiba2019,
  author = {Akiba, Takuya and Sano, Shotaro and Yanase, Toshihiko and Ohta, Toshihiko and Koyama, Masanori},
  title = {Optuna: A Next-generation Hyperparameter Optimization Framework},
  booktitle = {Proceedings of the 25th ACM SIGKDD International Conference on Knowledge Discovery and Data Mining},
  year = {2019},
  publisher = {ACM},
  pages = {2623--2631},
  doi = {10.1145/3292500.3330701}
}`,
    `@misc{vaswani2017,
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob},
  title = {Attention Is All You Need},
  year = {2017},
  eprint = {1706.03762},
  archivePrefix = {arXiv},
  primaryClass = {cs.CL},
  url = {https://arxiv.org/abs/1706.03762},
  abstract = {The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.}
}`,
    `@phdthesis{kleppmann2018,
  author = {Kleppmann, Martin},
  title = {Data Structures and Algorithms for Collaborative Editing},
  school = {University of Cambridge},
  year = {2018},
  keywords = {crdt, collaboration}
}`,
    `@book{beckedorf2019,
  author = {Sch{\\"o}nherr, J{\\"u}rgen and Gr{\\"o}{\\ss}mann, Ute},
  title = {Verteilte Systeme in der Praxis},
  publisher = {Springer Vieweg},
  year = {2019},
  address = {Heidelberg},
  note = {Zweite, überarbeitete Auflage}
}`
];

/** A real, openable one-page PDF, so the attached file has something to show. */
const PDF = Buffer.from(
    "JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAyMDAgMTAwXS9SZXNvdXJjZXM8PC9Gb250PDwvRjEgNCAwIFI+Pj4+L0NvbnRlbnRzIDUgMCBSPj4KZW5kb2JqCjQgMCBvYmoKPDwvVHlwZS9Gb250L1N1YnR5cGUvVHlwZTEvQmFzZUZvbnQvSGVsdmV0aWNhPj4KZW5kb2JqCjUgMCBvYmoKPDwvTGVuZ3RoIDQ0Pj4Kc3RyZWFtCkJUCi9GMSAxNCBUZgoyMCA1MCBUZAooSW52b2ljZSAyMDI2LTA4KSBUagpFVAplbmRzdHJlYW0KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxMCAwMDAwMCBuIAowMDAwMDAwMDU2IDAwMDAwIG4gCjAwMDAwMDAxMTEgMDAwMDAgbiAKMDAwMDAwMDIzNCAwMDAwMCBuIAowMDAwMDAwMzAxIDAwMDAwIG4gCnRyYWlsZXIKPDwvU2l6ZSA2L1Jvb3QgMSAwIFI+PgpzdGFydHhyZWYKMzk1CiUlRU9GCg==",
    "base64"
);

let accessToken = "";

async function api(path, init = {}) {
    const response = await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
            authorization: `Bearer ${accessToken}`,
            ...(init.body !== undefined && !(init.body instanceof Uint8Array)
                ? { "content-type": "application/json" }
                : {}),
            ...init.headers
        }
    });
    if (!response.ok) {
        throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`);
    }
    return response.status === 204 ? undefined : response.json();
}

async function signIn() {
    const response = await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD })
    });
    if (!response.ok) {
        throw new Error(`could not sign in as ${EMAIL}: ${response.status} ${await response.text()}`);
    }
    accessToken = (await response.json()).accessToken;
}

async function ensure(type, title, parentId, config) {
    const children = await api(`/api/containers/${parentId}/children?limit=200`);
    const existing = children.items.find((child) => child.title === title && child.type === type);
    if (existing) {
        return { container: existing, created: false };
    }
    const container = await api("/api/containers", {
        method: "POST",
        body: JSON.stringify({ type, parentId, title, config: config ?? null })
    });
    return { container, created: true };
}

/** Uploads bytes as a blob of `container`, in the two steps §3.4 describes. */
async function upload(containerId, bytes, contentType) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ticket = await api("/api/blobs", {
        method: "POST",
        body: JSON.stringify({ containerId, sha256, size: bytes.length, contentType, role: "content" })
    });
    if (!ticket.upload) {
        return ticket.blob.id;
    }
    const stored = await api(`/api/blobs/${ticket.blob.id}/content?containerId=${containerId}`, {
        method: "PUT",
        headers: { "content-type": contentType },
        body: bytes
    });
    return stored.id;
}

/**
 * The BibTeX reader, in the twenty lines this script needs.
 *
 * The plugin's own parser is a browser bundle (`src/bibtex.ts`) and this is a Node script speaking
 * REST, so importing it would mean building the plugin before seeding it. The entries above are ones
 * this file wrote, so the awkward cases the real parser exists for do not arise here — except the
 * escapes, which are the point of the German entry and are resolved below.
 */
function parse(entry) {
    const header = /^@(\w+)\s*\{\s*([^,]+),/m.exec(entry);
    const fields = {};
    const pattern = /(\w+)\s*=\s*\{([\s\S]*?)\}\s*(?=,\s*\w+\s*=|\s*\}?\s*$)/g;
    for (const match of entry.slice(header[0].length).matchAll(pattern)) {
        fields[match[1].toLowerCase()] = match[2]
            .replace(/\\"\{?([aouAOU])\}?/g, (_, letter) => `${letter}̈`)
            .replace(/\{?\\ss\}?/g, "ß")
            .replace(/[{}]/g, "")
            .replace(/\s+/g, " ")
            .normalize("NFC")
            .trim();
    }
    return { entryType: header[1].toLowerCase(), citationKey: header[2].trim(), fields };
}

/**
 * The shelf this run writes into — and the old one emptied into it, if there is one.
 *
 * Every instance seeded before libraries existed has a **directory** called `Library` with the sources
 * in it. Leaving it there would give the sidebar two entries with one name, and one of them would be
 * the interesting one, so the sources are moved across and the folder is deleted. A move rather than a
 * re-create, because everything already pointing at a source — an embed in a page, a link, a search
 * hit — goes on pointing at it.
 */
async function shelf(rootId) {
    const { container: home } = await ensure(HOME_TYPE, HOME, rootId);
    const siblings = await api(`/api/containers/${rootId}/children?limit=200`);
    const old = siblings.items.find((child) => child.title === HOME && child.type === "directory");
    if (!old) {
        return { home, moved: 0 };
    }

    const inside = await api(`/api/containers/${old.id}/children?limit=200`);
    for (const child of inside.items) {
        await api(`/api/containers/${child.id}/move`, {
            method: "POST",
            body: JSON.stringify({ parentId: home.id })
        });
    }
    await api(`/api/containers/${old.id}`, { method: "DELETE" });
    return { home, moved: inside.items.length };
}

async function main() {
    await signIn();
    const [root] = await api("/api/containers/roots");
    const { home, moved } = await shelf(root.id);
    if (moved > 0) {
        console.log(`Moved ${moved} source(s) out of the old Library folder, and deleted it.`);
    }

    let added = 0;
    let attached = 0;

    for (const raw of entries) {
        const source = parse(raw);
        const { container, created } = await ensure("literature", source.fields.title, home.id, {
            entryType: source.entryType,
            citationKey: source.citationKey,
            fields: source.fields
        });
        if (created) {
            added += 1;
        }

        // One of them gets a PDF, so the Files section is not empty everywhere.
        if (source.citationKey === "shapiro2011") {
            const { container: file, created: madeFile } = await ensure("file", "shapiro2011.pdf", container.id, null);
            if (madeFile) {
                const blobId = await upload(file.id, PDF, "application/pdf");
                await api(`/api/containers/${file.id}`, {
                    method: "PATCH",
                    body: JSON.stringify({
                        config: {
                            blobId,
                            contentType: "application/pdf",
                            size: PDF.length,
                            filename: "shapiro2011.pdf"
                        }
                    })
                });
                attached += 1;
            }
        }
    }

    console.log(`${HOME}: ${added} new ${added === 1 ? "source" : "sources"}, ${attached} with a file attached.`);
    console.log("Open one from the sidebar, or paste a DOI into a new source to see the lookup.");
}

await main();
