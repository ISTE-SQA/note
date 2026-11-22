import { requestConfirmation } from "@/state/confirm";
import { deleteViewGroup } from "@/state/layout";

/**
 * Deletes the workspace `groupId`, called `displayName` in the question, once the person has
 * confirmed it — from the rail's menu and from the phone's alike.
 */
export async function confirmDeleteWorkspace(groupId: string, displayName: string): Promise<void> {
    const confirmed = await requestConfirmation(`Delete “${displayName}”?`, {
        description: "The workspace and its layout are removed. The containers in its tabs are untouched.",
        confirmLabel: "Delete"
    });
    if (confirmed) {
        await deleteViewGroup(groupId);
    }
}
