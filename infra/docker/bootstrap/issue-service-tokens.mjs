/**
 * Issues one service token per plugin that has a backend, and writes them into a Kubernetes Secret.
 *
 * ## Why this exists at all
 *
 * A service token is not derivable. `PluginRegistry.issueServiceToken` mints a random opaque value,
 * stores a hash of it for verifying inbound calls and a sealed copy for the platform's own outbound
 * ones (ADR 0010), and returns the plaintext exactly once. OpenTofu therefore cannot generate it and
 * cannot read it back — the only process that can put it somewhere useful is one running next to the
 * database, which is this job.
 *
 * ## Why it refuses to re-issue
 *
 * Re-issuing invalidates the previous token, so a job that ran unconditionally would break every
 * running plugin service each time `tofu apply` touched it. It reads the Secret first and only mints
 * for keys that are missing, which makes a re-apply a no-op and makes rotation an explicit act:
 * delete the key (or the Secret) and apply again.
 *
 * Requires `plugins:sync` to have run — `issueServiceToken` starts by looking the plugin row up.
 */
import pino from "pino";
import { readFile } from "node:fs/promises";
import { loadConfig } from "../packages/server/dist/config.js";
import { SecretBox } from "../packages/server/dist/crypto/secretbox.js";
import { createDatabase } from "../packages/server/dist/db/index.js";
import { PluginRegistry } from "../packages/server/dist/plugins/registry.js";

/**
 * Secret key ← plugin id. The key is the plugin's short name; each Deployment mounts only its own.
 *
 * `PLUGIN_BACKENDS` is the same map as JSON, and the deployment passes it — built from the one list
 * in `infra/tofu/main.tf` that also decides which Deployments exist. Without it this file was a
 * second list of the same thing, and the failure when the two disagreed was silent in the direction
 * that matters: a backend with no key in the Secret does not crash the job, it crash-loops its own
 * pod hours later with "no service token", which reads as a bug in the plugin.
 *
 * The literal below is the fallback for running this by hand, and is kept complete for that reason.
 */
const backends = process.env.PLUGIN_BACKENDS
    ? JSON.parse(process.env.PLUGIN_BACKENDS)
    : {
          calendar: "dev.note.calendar",
          excalidraw: "dev.note.excalidraw",
          hylimo: "dev.note.hylimo",
          literature: "dev.note.literature",
          mail: "dev.note.mail",
          mediawiki: "dev.note.mediawiki",
          rocketchat: "dev.note.rocketchat",
          table: "dev.note.table"
      };

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const namespace = process.env.POD_NAMESPACE ?? (await readFile(`${serviceAccount}/namespace`, "utf8")).trim();
const secretName = process.env.TOKEN_SECRET_NAME ?? "note-plugin-service-tokens";
const apiServer = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? 443}`;
const secretUrl = `${apiServer}/api/v1/namespaces/${namespace}/secrets/${secretName}`;

const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

/**
 * The API server is reached with the pod's own credentials. `NODE_EXTRA_CA_CERTS` is set to the
 * service account's CA in the job spec — trusting it here with a permissive TLS agent instead would
 * mean this job accepted any certificate, and it is holding every plugin credential in the cluster.
 */
async function kube(method, body) {
    const token = await readFile(`${serviceAccount}/token`, "utf8");
    const headers = { authorization: `Bearer ${token.trim()}` };
    if (body) {
        headers["content-type"] = "application/merge-patch+json";
    }
    const response = await fetch(secretUrl, { method, headers, body: body && JSON.stringify(body) });
    if (!response.ok) {
        throw new Error(`${method} ${secretName} → ${response.status} ${await response.text()}`);
    }
    return response.json();
}

async function main() {
    const existing = await kube("GET");
    const present = new Set(Object.keys(existing.data ?? {}));
    const missing = Object.entries(backends).filter(([key]) => !present.has(key));

    if (missing.length === 0) {
        log.info("every plugin service already has a token; nothing to issue");
        return;
    }

    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const registry = new PluginRegistry(db, log, fetch, new SecretBox(config));

    const issued = {};
    try {
        for (const [key, pluginId] of missing) {
            issued[key] = (await registry.issueServiceToken(pluginId)).token;
            log.info({ plugin: pluginId }, "issued a service token");
        }
    } finally {
        await close();
    }

    await kube("PATCH", { stringData: issued });
    log.info({ count: Object.keys(issued).length }, "wrote the tokens into the Secret");
}

await main();
