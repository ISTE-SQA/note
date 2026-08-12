import { sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { uuidv7 } from "uuidv7";
import { hashPassword } from "../auth/passwords.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { identities, users } from "../db/schema.js";

/**
 * Creates the first administrator. There is no public signup (D15), so this is the only way an empty
 * installation gets its first account; every further account comes from an invitation issued by it.
 *
 * Non-interactive when SEED_ADMIN_EMAIL/SEED_ADMIN_PASSWORD are set, which is how CI and the
 * container entrypoint use it. With no password set it generates one and prints it once.
 */
async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase({ ...config, DATABASE_POOL_MAX: 1 });

    try {
        const email = config.SEED_ADMIN_EMAIL;
        const [existing] = await db
            .select({ id: users.id, role: users.role })
            .from(users)
            .where(sql`lower(${users.email}) = lower(${email})`)
            .limit(1);

        if (existing) {
            if (existing.role !== "admin") {
                await db
                    .update(users)
                    .set({ role: "admin", updatedAt: new Date() })
                    .where(sql`${users.id} = ${existing.id}`);
                console.log(`Promoted existing account ${email} to admin.`);
            } else {
                console.log(`Admin ${email} already exists; nothing to do.`);
            }
            return;
        }

        let password = config.SEED_ADMIN_PASSWORD;
        let generated = false;
        if (!password) {
            if (process.stdin.isTTY) {
                const rl = createInterface({ input: process.stdin, output: process.stdout });
                password = await rl.question(`Password for ${email} (blank to generate): `);
                rl.close();
            }
            if (!password) {
                password = randomBytes(18).toString("base64url");
                generated = true;
            }
        }

        // Development is allowed a short one: the account this makes on a laptop is typed into a
        // login form twenty times a day and guards nothing. `set-password` draws the line the same way.
        if (password.length < 12 && config.NODE_ENV !== "development") {
            throw new Error("Password must be at least 12 characters");
        }

        const userId = uuidv7();
        await db.transaction(async (tx) => {
            await tx.insert(users).values({
                id: userId,
                email,
                displayName: "Administrator",
                role: "admin",
                passwordHash: await hashPassword(password)
            });
            await tx.insert(identities).values({
                id: uuidv7(),
                userId,
                provider: "local",
                subject: userId
            });
        });

        console.log(`Created admin ${email}`);
        if (generated) {
            console.log(`Generated password: ${password}`);
            console.log("This is the only time it is shown.");
        }
    } finally {
        await close();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
