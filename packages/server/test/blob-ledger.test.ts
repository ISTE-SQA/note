import { describe, expect, it } from "vitest";
import { BlobLedger } from "../src/blobs/ledger.js";
import type { ContainerChangeEvent } from "../src/containers/service.js";
import type { Database, Transaction } from "../src/db/index.js";

/**
 * The ledger's announcements belong to the transaction that queued them.
 *
 * The database is faked because what is under test is the bookkeeping around it — which events go
 * out, and when — and two interleaved transactions are far easier to pin in place with promises than
 * with two real connections. Each fake transaction answers `touch`'s update with a parent id and
 * nothing else; `commit` is the moment its callback returns.
 */
function fakeDatabase(): Database {
    const tx = () => ({
        update: () => ({
            set: () => ({ where: () => ({ returning: async () => [{ parentId: "parent" }] }) })
        })
    });
    return {
        transaction: async <T>(work: (tx: Transaction) => Promise<T>) => work(tx() as unknown as Transaction)
    } as unknown as Database;
}

/** A promise and the function that resolves it, so a test can hold a transaction open. */
function gate(): { opened: Promise<void>; open: () => void } {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { opened, open };
}

function ledger(): { ledger: BlobLedger; announced: string[] } {
    const announced: string[] = [];
    const subject = new BlobLedger(fakeDatabase());
    subject.attachChanged((event: ContainerChangeEvent) => announced.push(event.containerId));
    return { ledger: subject, announced };
}

describe("BlobLedger.transaction", () => {
    it("does not announce what another, still open transaction touched", async () => {
        const { ledger: subject, announced } = ledger();
        const touchedA = gate();
        const commitA = gate();

        const a = subject.transaction(async (tx) => {
            await subject.touch(tx, "container-a");
            touchedA.open();
            await commitA.opened;
        });
        await touchedA.opened;

        // B starts after A has queued its change, and commits while A is still open.
        await subject.transaction(async (tx) => {
            await subject.touch(tx, "container-b");
        });
        expect(announced).toEqual(["container-b"]);

        commitA.open();
        await a;
        expect(announced).toEqual(["container-b", "container-a"]);
    });

    it("announces nothing for a transaction that rolled back, then or later", async () => {
        const { ledger: subject, announced } = ledger();
        await expect(
            subject.transaction(async (tx) => {
                await subject.touch(tx, "container-a");
                throw new Error("rolled back");
            })
        ).rejects.toThrow("rolled back");
        expect(announced).toEqual([]);

        await subject.transaction(async (tx) => {
            await subject.touch(tx, "container-b");
        });
        expect(announced).toEqual(["container-b"]);
    });

    it("refuses a touch in a transaction it did not open", async () => {
        const { ledger: subject } = ledger();
        await expect(fakeDatabase().transaction(async (tx) => subject.touch(tx, "container-a"))).rejects.toThrow(
            /BlobLedger.transaction/
        );
    });
});
