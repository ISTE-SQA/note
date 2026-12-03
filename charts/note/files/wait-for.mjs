// Waits until one precondition holds, then exits 0. Runs as an init container in the server image
// (node is there, and so is the `postgres` driver). This is how the chart orders its bootstrap
// Jobs and the server without Helm hooks — see README.md, "How the bootstrap is ordered".
//
//   wait-for.mjs tcp <host> <port>    a TCP connection succeeds
//   wait-for.mjs postgres             a TCP connection to DATABASE_URL's host and port succeeds
//   wait-for.mjs migrations           every Drizzle migration shipped in this image is recorded in the
//                                     database (the migrator's own rule: the newest journal `when`
//                                     is <= max(created_at) in drizzle.__drizzle_migrations)
//   wait-for.mjs job <name>           Job <name> in this namespace has succeeded; exits 1 if it failed
//   wait-for.mjs rollout <name>…      every Deployment named has finished rolling out (no old replicas)
//
// It waits for ever; a pod stuck in Init names what it is waiting for in its log.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { pathToFileURL } from "node:url";

const [check, ...args] = process.argv.slice(2);
const intervalMs = 5000;

class Fatal extends Error {}

function tcp(host, port) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port: Number(port) });
        socket.setTimeout(3000);
        socket.once("connect", () => {
            socket.destroy();
            resolve(null);
        });
        socket.once("timeout", () => {
            socket.destroy();
            resolve(`${host}:${port} does not answer`);
        });
        socket.once("error", (error) => resolve(`${host}:${port} ${error.code ?? error.message}`));
    });
}

function databaseURL() {
    if (!process.env.DATABASE_URL) {
        throw new Fatal("DATABASE_URL is not set");
    }
    return new URL(process.env.DATABASE_URL);
}

let sql;
async function migrations() {
    const journal = JSON.parse(await readFile("/app/packages/server/drizzle/meta/_journal.json", "utf8"));
    const want = Math.max(...journal.entries.map((entry) => entry.when));
    if (!sql) {
        const require = createRequire("/app/packages/server/package.json");
        const { default: postgres } = await import(pathToFileURL(require.resolve("postgres")).href);
        sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 5, onnotice: () => {} });
    }
    try {
        const [row] = await sql`select max(created_at) as have from drizzle.__drizzle_migrations`;
        const have = row?.have == null ? 0 : Number(row.have);
        return have >= want ? null : `the database's newest migration is ${have}, this image's is ${want}`;
    } catch (error) {
        // 42P01 undefined_table, 3F000 invalid_schema_name: nothing has been migrated yet.
        if (error.code === "42P01" || error.code === "3F000") {
            return "no migration has been applied yet";
        }
        return `database: ${error.code ?? error.message}`;
    }
}

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
async function kube(path) {
    const token = (await readFile(`${serviceAccount}/token`, "utf8")).trim();
    const namespace = process.env.POD_NAMESPACE ?? (await readFile(`${serviceAccount}/namespace`, "utf8")).trim();
    const host = process.env.KUBERNETES_SERVICE_HOST;
    const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
    const url = `https://${host.includes(":") ? `[${host}]` : host}:${port}${path.replace("{namespace}", namespace)}`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (response.status === 404) {
        return null;
    }
    if (response.status === 401 || response.status === 403) {
        // The Role is rendered with the exact names this pod asks for; a refusal is a chart bug.
        throw new Fatal(`GET ${path} → ${response.status} ${await response.text()}`);
    }
    if (!response.ok) {
        throw new Error(`GET ${path} → ${response.status}`);
    }
    return response.json();
}

async function job(name) {
    const found = await kube(`/apis/batch/v1/namespaces/{namespace}/jobs/${name}`);
    if (!found) {
        return `job ${name} does not exist yet`;
    }
    if ((found.status?.succeeded ?? 0) >= 1) {
        return null;
    }
    if (found.status?.conditions?.some((c) => c.type === "Failed" && c.status === "True")) {
        throw new Fatal(`job ${name} failed; see kubectl logs job/${name}`);
    }
    return `job ${name} has not succeeded yet`;
}

/** The first of several Deployments that has not finished rolling out, or null when none. */
async function rollout(...names) {
    for (const name of names) {
        const reason = await rolledOut(name);
        if (reason) {
            return reason;
        }
    }
    return null;
}

async function rolledOut(name) {
    const found = await kube(`/apis/apps/v1/namespaces/{namespace}/deployments/${name}`);
    if (!found) {
        return `deployment ${name} does not exist yet`;
    }
    const want = found.spec?.replicas ?? 1;
    const status = found.status ?? {};
    if ((status.observedGeneration ?? 0) < found.metadata.generation) {
        return `deployment ${name}: the controller has not seen the new spec yet`;
    }
    if ((status.updatedReplicas ?? 0) < want) {
        return `deployment ${name}: ${status.updatedReplicas ?? 0} of ${want} replicas updated`;
    }
    if ((status.replicas ?? 0) > (status.updatedReplicas ?? 0)) {
        return `deployment ${name}: old replicas are still running`;
    }
    if ((status.availableReplicas ?? 0) < want) {
        return `deployment ${name}: ${status.availableReplicas ?? 0} of ${want} replicas available`;
    }
    return null;
}

const checks = {
    tcp: (host, port) => tcp(host, port),
    postgres: () => {
        const url = databaseURL();
        return tcp(url.hostname, url.port || "5432");
    },
    migrations,
    job,
    rollout
};

if (!checks[check]) {
    console.error(`usage: wait-for.mjs ${Object.keys(checks).join("|")} [args]`);
    process.exit(2);
}

let last = "";
for (;;) {
    let reason;
    try {
        reason = await checks[check](...args);
    } catch (error) {
        if (error instanceof Fatal) {
            console.error(error.message);
            process.exit(1);
        }
        reason = error.message;
    }
    if (reason === null) {
        console.log(`ready: ${[check, ...args].join(" ")}`);
        break;
    }
    if (reason !== last) {
        console.log(`waiting: ${reason}`);
        last = reason;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
}
await sql?.end({ timeout: 1 });
