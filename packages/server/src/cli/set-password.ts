import { and, isNull, sql } from "drizzle-orm";
import { createInterface } from "node:readline/promises";
import { hashPassword } from "../auth/passwords.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { sessions, users } from "../db/schema.js";

/**
 * Sets an account's password from the machine the database is on.
 *
 * `seed:admin` only ever *creates*, on purpose — an idempotent seed that quietly reset a password on
 * every deploy would be a way to lose an account to a stale environment variable. So the case it
 * cannot cover is the one that actually comes up: the password is forgotten, or a development box
 * wants a throwaway one. That is this.
 *
 *     npm run set:password -- someone@example.com            # asks for the password
 *     npm run set:password -- someone@example.com hunter2    # or takes it as an argument
 *
 * Every live session of that account is revoked with it. A password change that leaves the old
 * cookies working is not a password change, and this is the only place in the codebase that can be
 * run by someone who is not the account holder.
 *
 * The 12-character minimum the invite flow enforces applies here too, except in development, where
 * the whole point is to be able to type `admin` and get on with it.
 */
async function main(): Promise<void> {
    const config = loadConfig();
    const [email, given] = process.argv.slice(2);
    if (!email) {
        throw new Error("Usage: npm run set:password -- <email> [password]");
    }

    const { db, close } = createDatabase({ ...config, DATABASE_POOL_MAX: 1 });
    try {
        const [account] = await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(sql`lower(${users.email}) = lower(${email})`)
            .limit(1);
        if (!account) {
            throw new Error(`No account with email ${email}`);
        }

        const password = await newPassword(given, account.email);

        const development = config.NODE_ENV === "development";
        if (password.length < 12 && !development) {
            throw new Error("Password must be at least 12 characters");
        }

        const passwordHash = await hashPassword(password);
        const now = new Date();
        const revoked = await db.transaction(async (tx) => {
            await tx
                .update(users)
                .set({ passwordHash, updatedAt: now })
                .where(sql`${users.id} = ${account.id}`);
            return tx
                .update(sessions)
                .set({ revokedAt: now })
                .where(and(sql`${sessions.userId} = ${account.id}`, isNull(sessions.revokedAt)))
                .returning({ id: sessions.id });
        });

        console.log(`Set the password for ${account.email}.`);
        console.log(`Revoked ${revoked.length} live session${revoked.length === 1 ? "" : "s"}.`);
        if (password.length < 12) {
            console.log("Shorter than the 12 characters an invited account has to choose — development only.");
        }
    } finally {
        await close();
    }
}

/** The password given as an argument or, at a terminal, typed in; throws when there is neither. */
async function newPassword(given: string | undefined, email: string): Promise<string> {
    let password = given;
    if (!password && process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        password = await rl.question(`New password for ${email}: `);
        rl.close();
    }
    if (!password) {
        throw new Error("No password given");
    }
    return password;
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
