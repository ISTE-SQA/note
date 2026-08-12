import { adminApi, privateRootId, testsRoot } from "./fixtures.js";

/**
 * Throws away the previous run's fixtures, before this one starts.
 *
 * Deleting at the start rather than at the end is deliberate: when a test fails, the containers it
 * made are still in the tree afterwards to be opened and looked at, and the next run still begins
 * from a clean sidebar. `DELETE /api/containers/:id` is a soft delete of the whole subtree, which is
 * exactly the granularity wanted here — one call takes everything the suite has ever made with it.
 */
export default async function globalSetup(): Promise<void> {
    const admin = await adminApi();
    try {
        const home = await privateRootId(admin);
        const listed = await admin.api.get(`/api/containers/${home}/children`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const previous = ((await listed.json()) as { items: { id: string; title: string }[] }).items.find(
            (item) => item.title === testsRoot
        );
        if (previous) {
            await admin.api.delete(`/api/containers/${previous.id}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
        }
    } finally {
        await admin.api.dispose();
    }
}
