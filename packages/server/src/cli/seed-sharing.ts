import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { hashPassword } from "../auth/passwords.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { containers as containerRows, identities, users } from "../db/schema.js";
import { buildApp } from "../http/app.js";
import type { ContainerService } from "../containers/service.js";
import type { SharingService } from "../containers/sharing.js";
import type { ContentWriter } from "../containers/content.js";
import type { App } from "../http/app.js";

/**
 * Test data for sharing (ADR 0112): a second person, who shares two folders with you, has one of
 * yours shared with them, and mirrors the same wiki you do.
 *
 * Sharing is the one feature nobody can try alone. Every other thing in the product can be looked at
 * on a development instance with one account; a share needs two, in both directions, with something
 * inside each — and building that by hand is six API calls and an invitation flow. So it is a command.
 *
 * ```
 * npm run seed:sharing                     # shares with SEED_ADMIN_EMAIL
 * npm run seed:sharing -- --for me@x.test  # …or with whoever you name
 * ```
 *
 * **Idempotent, and it makes nothing it cannot find.** Everything is looked up by title first, so
 * running it twice leaves one of each rather than two — which matters because the thing it seeds is
 * a sidebar, and a sidebar with four folders called "Shared by Robin" tests nothing.
 *
 * The wiki is the half that is only ever wrong in production, and the reason it is here rather than
 * in a comment: a shared subtree that a **plugin service** keeps filling in. See {@link ensureSameWiki}.
 *
 * It goes through `ContainerService` and `SharingService` rather than writing rows, deliberately: the
 * containment tree is a CRDT with SQL mirrored from it (ADR 0003), so an `insert` here would make
 * data the reconciler disagrees with — and the point of test data is to be indistinguishable from the
 * real thing.
 */

/** The person this makes. A member, not an administrator: a collaborator is the case being tested. */
const partnerEmail = process.env.SEED_SHARING_EMAIL ?? "robin@note.local";
const partnerName = process.env.SEED_SHARING_NAME ?? "Robin Demo";
const partnerPassword = process.env.SEED_SHARING_PASSWORD ?? "sharing-demo-password";

async function main(): Promise<void> {
    const config = loadConfig();
    const target = argument("--for") ?? config.SEED_ADMIN_EMAIL;

    const { db, close } = createDatabase({ ...config, DATABASE_POOL_MAX: 4 });
    const app = await buildApp(config, { db });
    const containers: ContainerService = app.server.containerService;
    const sharing = app.server.sharing;
    const content = app.server.contentWriter;

    try {
        const you = await findUser(db, target);
        if (!you) {
            throw new Error(`No account for ${target}. Run seed:admin first, or pass --for <email>.`);
        }
        const partner = await ensurePartner(db);

        const yourRoot = await containers.ensureUserRoot(you.id);
        const theirRoot = await containers.ensureUserRoot(partner.id);

        const seeding: Seeding = { containers, content, sharing, youId: you.id, partnerId: partner.id };
        await shareTheirFolders(seeding, theirRoot.id);
        await shareYourFolder(seeding, yourRoot.id);

        // --- the wiki you both mirror ---------------------------------------------------------------
        const wiki = await ensureSameWiki(app, db, containers, you.id, partner.id, theirRoot.id);
        if (wiki) {
            await addGrant(sharing, partner.id, wiki.id, you.id, "view");
        }

        printSummary(target, wiki);
    } finally {
        await app.close();
        await close();
    }
}

/** The two accounts being seeded, and the services every seeding step goes through. */
interface Seeding {
    containers: ContainerService;
    content: ContentWriter;
    sharing: SharingService;
    youId: string;
    partnerId: string;
}

/** Robin's two folders under `theirRootId`, shared with you at `edit` and at `view`. */
async function shareTheirFolders(s: Seeding, theirRootId: string): Promise<void> {
    // --- what they share with you -------------------------------------------------------------
    //
    // A folder with something in it, at `edit`, because the interesting half of a share is what
    // you can do inside it: creating here makes a container owned by *them*, which is the rule
    // ADR 0112 is mostly about and the one that is invisible until you try it.
    const theirs = await ensureDirectory(s.containers, s.partnerId, theirRootId, "Robin's plans");
    await ensureDocument(
        s.containers,
        s.content,
        s.partnerId,
        theirs.id,
        "Kick-off notes",
        "# Kick-off\n\nWhat we agreed:\n\n- Robin writes the plan\n- You can edit this page, because the folder it is in was shared at `edit`\n"
    );
    await ensureDirectory(s.containers, s.partnerId, theirs.id, "Drafts");
    await addGrant(s.sharing, s.partnerId, theirs.id, s.youId, "edit");

    // A second one at `view`, so the difference between the two levels is on screen: this one
    // refuses a new child, a rename and a delete, and the row says so by what it will not do.
    const readOnly = await ensureDirectory(s.containers, s.partnerId, theirRootId, "Robin's reading list");
    await ensureDocument(
        s.containers,
        s.content,
        s.partnerId,
        readOnly.id,
        "Papers to read",
        "# Papers to read\n\nThis folder was shared at `view`, so this page is rendered rather than editable.\n\n1. Something about movable trees\n2. Something about fractional indexing\n"
    );
    await addGrant(s.sharing, s.partnerId, readOnly.id, s.youId, "view");
}

/** Your folder under `yourRootId`, shared with Robin at `edit`. */
async function shareYourFolder(s: Seeding, yourRootId: string): Promise<void> {
    // --- what you share with them -------------------------------------------------------------
    const yours = await ensureDirectory(s.containers, s.youId, yourRootId, "Shared with Robin");
    await ensureDocument(
        s.containers,
        s.content,
        s.youId,
        yours.id,
        "Agenda",
        "# Agenda\n\nRobin can edit this, and anything either of us makes in this folder belongs to you — ownership follows the tree (ADR 0112).\n"
    );
    await addGrant(s.sharing, s.youId, yours.id, s.partnerId, "edit");
}

/** Prints what the run left you with, and how to sign in as the other account. */
function printSummary(target: string, wiki: { id: string; title: string } | undefined): void {
    console.log(`Signed in as ${target}, you now have:`);
    console.log(`  · “Robin's plans” shared with you at edit, and “Robin's reading list” at view`);
    console.log(`  · “Shared with Robin” in your own tree, shared out at edit`);
    if (wiki) {
        console.log(`  · “${wiki.title}” — the same wiki, mirrored under their account and shared at view`);
    } else {
        console.log("  · no wiki: this account mirrors none, so there was nothing to point them at");
    }
    console.log("");
    console.log(`The other account is ${partnerEmail} / ${partnerPassword}`);
}

/**
 * The wiki this account already mirrors, mirrored under the other account too and shared back.
 *
 * A shared *folder* is the easy half of ADR 0112 and the seeded pair above covers it. This is the
 * other half, and the one that is only ever wrong in production: a subtree that a **plugin service**
 * fills in, inside somebody else's tree. The mediawiki service reaches containers by their declared
 * type and not by who owns them (`AclService.resolveService`), so it mirrors Robin's site exactly as
 * it mirrors yours — and every page it makes belongs to Robin, because ownership follows the tree,
 * while you read all of it through one grant on the site at the top.
 *
 * It is the same wiki on purpose. Two mirrors of one source, side by side under two accounts, is what
 * makes the shared copy legible as a *copy* rather than as a folder that happens to have pages in it.
 *
 * Only the site's settings are copied — its address, how it signs in, how wide a window it keeps —
 * plus its credentials, which are re-sealed into the new container by the same split that stores them
 * when somebody fills the dialog in. The mirror's own bookkeeping (what it has seen, when it last
 * looked) is left behind: that is this container's memory of its own passes, not part of the wiki.
 *
 * Nothing happens if this account mirrors no wiki. A development instance without the plugin is the
 * ordinary case, and a seed command that fails there is a seed command nobody runs.
 */
async function ensureSameWiki(
    app: App,
    db: ReturnType<typeof createDatabase>["db"],
    containers: ContainerService,
    yourId: string,
    partnerId: string,
    theirRoot: string
): Promise<{ id: string; title: string } | undefined> {
    const [source] = await db
        .select({ id: containerRows.id, title: containerRows.title, config: containerRows.config })
        .from(containerRows)
        .where(
            and(
                eq(containerRows.type, SITE),
                eq(containerRows.ownerId, yourId),
                isNull(containerRows.deletedAt),
                isNull(containerRows.linkTargetId)
            )
        )
        .orderBy(asc(containerRows.createdAt))
        .limit(1);
    if (!source) {
        return undefined;
    }

    const descriptor = await app.server.containerTypes.describeType(SITE);
    const settings = siteSettings(source.config);
    const secrets = await app.server.secrets.values(source.id, descriptor.pluginId);

    const page = await containers.children(partnerId, theirRoot, { limit: 500, includeDeleted: false });
    const existing = page.items.find((item) => item.title === source.title && item.type === SITE);
    if (existing) {
        // Kept in step rather than left as it was found: an address edited on your own site after an
        // earlier run would otherwise leave the shared copy quietly mirroring a wiki that has moved.
        // Merged, not replaced — everything the mirror has written about its own passes stays.
        const current = (existing.config ?? {}) as Record<string, unknown>;
        const stale = Object.entries(settings).some(([key, value]) => current[key] !== value);
        if (stale) {
            await containers.update(partnerId, existing.id, { config: { ...current, ...settings, ...secrets } });
        }
        return { id: existing.id, title: existing.title };
    }

    const made = await containers.create(partnerId, {
        type: SITE,
        parentId: theirRoot,
        title: source.title,
        icon: null,
        // The credentials go in with the settings and are taken straight back out by `splitSecrets`,
        // which is the only way anything writes a container's secrets.
        config: { ...settings, ...secrets },
        linkTo: null
    });
    return { id: made.id, title: made.title };
}

const SITE = "mediawiki-site";

/** What a site *is*, as against what its mirror has learnt since. */
function siteSettings(config: unknown): Record<string, unknown> {
    const source = (config ?? {}) as Record<string, unknown>;
    const settings: Record<string, unknown> = {};
    for (const key of ["url", "auth", "username", "namespace", "pages", "categories"]) {
        if (key in source) {
            settings[key] = source[key];
        }
    }
    return settings;
}

/**
 * Adds one grant, keeping the ones that are already there.
 *
 * `SharingService.share` replaces the list wholesale, which is what the dialog does and is right for
 * it — and wrong here. Run for a second person, this command reuses Robin's same folders (they are
 * found by title, which is what makes it idempotent), so a plain `share` handed the new target the
 * folder and **silently took it away from whoever had it before**. Which is exactly what happened:
 * seeding for the e2e account un-shared the developer's own copy, and the sidebar was then correctly
 * reporting that nothing was shared.
 */
async function addGrant(
    sharing: SharingService,
    ownerId: string,
    containerId: string,
    subjectId: string,
    level: "view" | "edit"
): Promise<void> {
    const current = await sharing.sharing(ownerId, containerId);
    const kept = current.direct
        .filter((entry) => entry.user.id !== subjectId)
        .map((entry) => ({ subjectId: entry.user.id, level: entry.level }));
    await sharing.share(ownerId, containerId, [...kept, { subjectId, level }]);
}

function argument(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

async function findUser(
    db: ReturnType<typeof createDatabase>["db"],
    email: string
): Promise<{ id: string } | undefined> {
    const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = lower(${email})`)
        .limit(1);
    return row;
}

/**
 * The other person, invited the short way.
 *
 * Accounts are invitation-only (D15) and this skips that door, which is the one liberty the command
 * takes: it is a development fixture, it names itself in the log, and going through the invitation
 * flow would mean minting a token and redeeming it to arrive at exactly this row.
 */
async function ensurePartner(db: ReturnType<typeof createDatabase>["db"]): Promise<{ id: string }> {
    const existing = await findUser(db, partnerEmail);
    if (existing) {
        return existing;
    }
    const id = uuidv7();
    await db.transaction(async (tx) => {
        await tx.insert(users).values({
            id,
            email: partnerEmail,
            displayName: partnerName,
            role: "member",
            passwordHash: await hashPassword(partnerPassword)
        });
        await tx.insert(identities).values({ id: uuidv7(), userId: id, provider: "local", subject: id });
    });
    console.log(`Created ${partnerEmail}`);
    return { id };
}

/** Find-or-create by title, which is what makes running this twice a no-op. */
async function ensureDirectory(
    containers: ContainerService,
    ownerId: string,
    parentId: string,
    title: string
): Promise<{ id: string }> {
    return ensureChild(containers, ownerId, parentId, "directory", title);
}

/**
 * A document with something in it.
 *
 * The text is not decoration: a document shared at `view` is *rendered* rather than edited, and an
 * empty one is a blank pane that looks exactly like the feature not working — which is what it was
 * mistaken for the first time somebody opened this fixture.
 */
async function ensureDocument(
    containers: ContainerService,
    content: ContentWriter,
    ownerId: string,
    parentId: string,
    title: string,
    text: string
): Promise<{ id: string }> {
    const container = await ensureChild(containers, ownerId, parentId, "document", title);
    await content.write(ownerId, container.id, "document", text, "replace");
    return container;
}

async function ensureChild(
    containers: ContainerService,
    ownerId: string,
    parentId: string,
    type: string,
    title: string
): Promise<{ id: string }> {
    const page = await containers.children(ownerId, parentId, { limit: 500, includeDeleted: false });
    const existing = page.items.find((item) => item.title === title && item.type === type);
    if (existing) {
        return existing;
    }
    return containers.create(ownerId, { type, parentId, title, icon: null, config: null, linkTo: null });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
