import { openContainer } from "@/components/search/navigate";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { api } from "@/state/auth";
import { requestConfiguration } from "@/state/configure";
import { creatableIn, describeType, isStructural } from "@/state/container-types";
import { create, reveal } from "@/state/containers";
import { compact } from "@/state/compact";
import { requestName } from "@/state/name-prompt";
import type { Container } from "@note/protocol";
import { requestRename } from "./state";

/**
 * Making a container from the sidebar, shared by the two places that offer it: a row's context menu,
 * and the empty space below the tree, which is the inside of the private root nobody sees.
 *
 * Both need the same three steps in the same order, and the order is the point: create, put it in
 * front of the person, then ask the new row to start renaming itself. The rename is a request rather
 * than a call because the row that will host the input does not exist yet — it appears when the
 * listing refreshes.
 *
 * **What "in front of the person" means depends on what was made.** A thing is opened as a
 * *permanent* tab: something just made is something meant to be worked in, not glanced at. A
 * **place** — a directory, and anything else a plugin declares `structural` — is revealed in the
 * tree and not opened at all, because a pane listing the nothing inside a directory made one second
 * ago is the tree repeating itself, and because the next thing that happens is the person typing its
 * name into the row.
 *
 * Opened `exact` (ADR 0087). Something just made in a place **is** that thing; a container created
 * inside a subtree that captures would otherwise open the application above it and be handed itself.
 */

/** The types that may be created inside a container of this type, from the cached registry. */
export function creatableTypes(parentType: string): ContainerTypeDescriptor[] {
    return creatableIn(parentType);
}

/**
 * Creates, shows and starts renaming. Returns whether anything was created.
 *
 * On a phone the rename comes first instead, as a dialog, and the container is created with its answer.
 *
 * A type that {@link ContainerTypeDescriptor.requiresConfiguration} takes the other road: it is asked
 * for its answers first (ADR 0010), and the rename is skipped because the dialog already asked for a
 * name. Everything after that is the same, which is why the two share this function rather than the
 * caller choosing between them — a mail account is shown exactly like a directory.
 */
export async function createInto(parentId: string, descriptor: ContainerTypeDescriptor): Promise<boolean> {
    if (descriptor.requiresConfiguration) {
        const configured = await requestConfiguration({ descriptor, parentId });
        if (configured) {
            void openContainer(configured, { exact: true });
        }
        return false;
    }

    // On a phone the name is asked for first (`state/name-prompt.ts`): the row that would host the
    // rename box is on the tree screen, and opening the new thing takes that screen away.
    const placeholder = `New ${descriptor.label}`;
    const title = compact.value
        ? await requestName(`New ${descriptor.label.toLowerCase()}`, { initial: placeholder, confirmLabel: "Create" })
        : placeholder;
    if (title === undefined) {
        return false;
    }
    const created = await create(parentId, descriptor.type, title);
    if (!created) {
        return false;
    }
    if (descriptor.structural || isStructural(descriptor.type)) {
        // A place, not a thing. Making a directory and being shown a pane listing the nothing that is
        // in it is the tree repeating itself in a worse place — the same reason a single click on such
        // a row expands rather than opens (`ContainerRow.open`) — and it puts a tab between the person
        // and the one thing they are certainly about to do, which is type the name. So it is revealed
        // where it was made, and the rename below has the row to itself.
        //
        // Not the same call as `openContainer`'s own structural branch, which only declines to open a
        // type whose plugin draws nothing for it: a directory *has* a view, and double-clicking one
        // deliberately opens that listing. Creating one is not that gesture.
        reveal(created.id);
    } else {
        void openContainer(created.id, { exact: true });
    }
    if (!compact.value) {
        requestRename(created.id);
    }
    return true;
}

/**
 * Reopens the dialog for a container that already exists — "Configure…" in its context menu.
 *
 * The stored credentials are asked for by *name* only, which is all any browser may know: the fields
 * come up blank and say "Unchanged", and leaving them that way keeps what is stored.
 */
export async function configureExisting(container: Container): Promise<void> {
    const descriptor = describeType(container.type);
    if (!descriptor) {
        return;
    }
    let secretNames: string[] = [];
    try {
        secretNames = await api.containerSecretNames(container.id);
    } catch {
        // Not fatal: the dialog then treats every secret as unset, so the fields are required and the
        // user retypes them. Worse than knowing, better than refusing to open.
    }
    await requestConfiguration({
        descriptor,
        existing: {
            id: container.id,
            title: container.title,
            config: container.config ?? {},
            secretNames
        }
    });
}
