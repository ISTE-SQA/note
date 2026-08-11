import { migrate } from "drizzle-orm/postgres-js/migrator";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";

/**
 * Applies pending Drizzle migrations and exits. Kept separate from the server so a deployment can run
 * migrations as its own step — a server that migrates on boot races with itself when replicas scale.
 */
const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase({ ...config, DATABASE_POOL_MAX: 1 });
    try {
        console.log(`Applying migrations from ${migrationsFolder}`);
        await migrate(db, { migrationsFolder });
        console.log("Migrations applied.");
    } finally {
        await close();
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
