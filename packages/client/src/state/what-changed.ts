import { desktopBridge } from "@/lib/desktop-update";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { currentUser } from "@/state/auth";
import { installedPlugins, pluginRegistryStatus } from "@/state/plugins";
import { toast } from "vue-sonner";

/**
 * Telling somebody that the thing they are looking at is not the thing they were looking at.
 *
 * Three parts of this product update themselves, on their own schedules, and until now not one of
 * them said so:
 *
 * - **The desktop application**, which installs on the way out (ADR 0101). The next launch is a
 *   different version and looks identical.
 * - **The shell**, which the app fetches from whichever server it is pointed at and caches (ADR
 *   0002), so upgrading a server upgrades every client on its next launch — deliberately without
 *   anybody reinstalling anything, and therefore without anybody being told.
 * - **The plugins**, which arrive the same way, and which are most of what the product *is* to
 *   somebody using it.
 *
 * For the plugins, only a plugin **arriving or leaving** is said. A plugin's version is a digest of
 * its build (ADR 0102) and the platform adopts a rebuild without anybody asking, so a new build is
 * background work: on a development box it happens on every save, and "Document was updated" once a
 * minute is a notice about nothing a person did or can do anything about.
 *
 * The failure this fixes is not a crash. It is a person deciding they misremembered where a button
 * was.
 *
 * ### Compared, not listened for
 *
 * The socket does carry `pluginChanged`, and it is used below — but on its own it is the wrong
 * instrument, because it only fires at a window that is **open at the time**. Almost every update
 * lands while the app is closed, which is exactly when nobody can be told. So the durable half is a
 * comparison: what is running now against what this browser last saw, which catches an update whether
 * or not anybody was watching it happen.
 *
 * Per user, because two accounts on one machine see different plugin sets, and in `localStorage`
 * because it is a fact about this installation rather than about the account — the same reason the
 * offline setting lives where it lives.
 */

const storagePrefix = "note.last-seen";

interface Seen {
    app?: string;
    shell?: string;
    plugins?: Record<string, string>;
}

function key(): string | undefined {
    const id = currentUser.value?.id;
    return id ? `${storagePrefix}.${id}` : undefined;
}

function read(): Seen | undefined {
    const at = key();
    if (!at) {
        return undefined;
    }
    try {
        const held = localStorage.getItem(at);
        return held ? (JSON.parse(held) as Seen) : undefined;
    } catch {
        // A private window, cleared site data, a policy. Nothing here is worth an error: the cost of
        // not knowing is one notice not shown.
        return undefined;
    }
}

function write(seen: Seen): void {
    const at = key();
    if (!at) {
        return;
    }
    try {
        localStorage.setItem(at, JSON.stringify(seen));
    } catch {
        // Full, or refused. The comparison simply happens again next time.
    }
}

/**
 * The plugins installed for this person, by id — as the registry says, and **not** as this window
 * managed to load them. It was the loaded ones: a plugin whose code could not be had (an app just
 * woken, a copy still arriving) was announced as removed, and as added again when it next loaded,
 * about an instance where nothing had changed at all.
 */
function installed(): Record<string, string> {
    return Object.fromEntries(installedPlugins.value.map((plugin) => [plugin.id, plugin.version]));
}

function nameOf(id: string): string {
    return installedPlugins.value.find((plugin) => plugin.id === id)?.name ?? id;
}

/**
 * What changed since this browser last looked, said once, on the way in.
 *
 * Called after the plugins have loaded, because a comparison run against an empty listing would
 * announce that every plugin had been removed. A first run records and says nothing: there is no
 * "was updated" without a previous version, and a notice on somebody's first launch is a notice
 * about nothing.
 */
export function noticeWhatChanged(): void {
    if (!key()) {
        return;
    }
    const before = read();
    // A registry that did not answer says nothing about what is installed: what was seen before stands.
    const known = pluginRegistryStatus.value === "ready";
    const now: Seen = { shell: __NOTE_VERSION__, plugins: known ? installed() : (before?.plugins ?? {}) };

    void (async () => {
        const bridge = desktopBridge();
        if (bridge?.desktop === true && typeof bridge.info === "function") {
            try {
                now.app = (await bridge.info()).version;
            } catch (error) {
                // The app did not answer. Nothing to say about a version nobody stated, and the rest
                // of the notice — the shell's own — is unaffected.
                logger.debug("the desktop app did not say which version it is", error);
            }
        }

        if (!before) {
            write(now);
            return;
        }

        if (before.app && now.app && before.app !== now.app) {
            toast.success(`Note was updated to ${now.app}`, {
                description: `This copy of the app is now version ${now.app}, up from ${before.app}.`
            });
        } else if (before.shell && now.shell && before.shell !== now.shell) {
            // Only when the app itself has not changed: a new installer usually brings a new shell
            // with it, and two notices about one update is one notice too many.
            toast.success("Note was updated", {
                description: `The workspace is now version ${now.shell}, up from ${before.shell}.`
            });
        }

        const wasThere = before.plugins ?? {};
        const added = Object.keys(now.plugins ?? {}).filter((id) => wasThere[id] === undefined);
        // Only when there was something to compare against: a plugin listing that arrived empty last
        // time would otherwise report the whole set as new.
        const gone = Object.keys(wasThere).filter((id) => now.plugins?.[id] === undefined);

        if (added.length > 0) {
            toast.success(describe(added.map(nameOf), "added"));
        }
        if (gone.length > 0) {
            // By id: a plugin that is gone is not in the listing, so there is no name to look up.
            toast.info(describe(gone, "removed"));
        }

        write(now);
    })();
}

/**
 * Naming them, up to a point.
 *
 * Three is where a list stops being a sentence somebody reads and starts being one they skip, and the
 * number is more use than the tail of the names anyway.
 */
function describe(names: string[], what: string): string {
    if (names.length === 1) {
        return `${names[0]} was ${what}`;
    }
    if (names.length <= 3) {
        return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} were ${what}`;
    }
    return `${names.length} plugins were ${what}`;
}

/**
 * And the live half, for the window that happens to be open when an administrator changes something.
 *
 * `installed` and `removed` only. `upgraded` is a rebuild the platform adopted on its own, which the
 * shell swaps in silently (see the file comment); `enabled`, `disabled` and `configured` are almost
 * always the person at this keyboard doing it in the settings dialog, and telling somebody what they
 * have just done is how an indicator earns being ignored.
 */
export function watchForPluginChanges(): void {
    connection.on((message) => {
        if (message.channel !== "system" || message.type !== "pluginChanged") {
            return;
        }
        if (message.change === "installed") {
            toast.success(`${nameOf(message.pluginId)} was added`);
        } else if (message.change === "removed") {
            toast.info(`${nameOf(message.pluginId)} was removed`);
        }
    });
}
