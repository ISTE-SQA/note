import { pluginManifestSchema, type PluginManifest } from "@note/protocol";
import { platformContainerTypes } from "../containers/registry.js";
import { badRequest } from "../http/errors.js";
import { fetchCapped, type FetchLike } from "./http.js";
import { verifySignature, type VerifiedSignature } from "./signature.js";

/**
 * Reading a plugin's build from where it is served: `plugin.json`, and `plugin.sig.json` beside it.
 *
 * Both arrive over the network from a machine the platform does not control, so they are treated as
 * hostile input at every step: capped, deadlined, schema-validated, and the signature checked against
 * the exact manifest bytes before either is believed.
 */

/** Manifests are small. Anything larger than this is a misconfiguration or an attack. */
const manifestMaxBytes = 512 * 1024;
/** A signature lists a hash per file; a bundle is a few hundred files at most. */
const signatureMaxBytes = 1024 * 1024;
const manifestTimeoutMs = 10_000;

/** A build as served: its manifest, and its signature when it has one. */
export interface FetchedBuild {
    manifest: PluginManifest;
    signature: VerifiedSignature | undefined;
}

/**
 * The build at `base`. Throws a 400 for a manifest that is missing or invalid, and for a signature
 * that is present and does not verify — that is never read as "unsigned". A 404 for the signature is
 * an unsigned plugin.
 */
export async function fetchBuild(fetchImpl: FetchLike, base: string): Promise<FetchedBuild> {
    const resource = await fetchCapped(fetchImpl, `${base}/plugin.json`, {
        timeoutMs: manifestTimeoutMs,
        maxBytes: manifestMaxBytes
    });
    if (resource.status !== 200) {
        throw badRequest(`${base}/plugin.json responded with ${resource.status}`);
    }
    const manifest = parseManifest(base, resource.body);
    return { manifest, signature: await fetchSignature(fetchImpl, base, resource.body, manifest.id) };
}

async function fetchSignature(
    fetchImpl: FetchLike,
    base: string,
    manifestBytes: Uint8Array,
    pluginId: string
): Promise<VerifiedSignature | undefined> {
    const resource = await fetchCapped(fetchImpl, `${base}/plugin.sig.json`, {
        timeoutMs: manifestTimeoutMs,
        maxBytes: signatureMaxBytes
    });
    if (resource.status === 404) {
        return undefined;
    }
    if (resource.status !== 200) {
        throw badRequest(`${base}/plugin.sig.json responded with ${resource.status}`);
    }
    let raw: unknown;
    try {
        raw = JSON.parse(new TextDecoder().decode(resource.body));
    } catch {
        throw badRequest(`${base}/plugin.sig.json is not valid JSON`);
    }
    return verifySignature(raw, manifestBytes, pluginId);
}

function parseManifest(base: string, body: Uint8Array): PluginManifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
        throw badRequest(`${base}/plugin.json is not valid JSON`);
    }

    const result = pluginManifestSchema.safeParse(parsed);
    if (!result.success) {
        const details: Record<string, string> = {};
        for (const issue of result.error.issues) {
            details[issue.path.join(".") || "(root)"] = issue.message;
        }
        throw badRequest(`${base}/plugin.json is not a valid plugin manifest`, details);
    }

    // `renders` is a claim about somebody else's type, so it is checked here rather than by the
    // schema: only the platform's own types may be drawn by a bundle that did not declare them
    // (ADR 0052). A plugin naming another plugin's type is refused outright.
    const platform = new Set(platformContainerTypes());
    const stolen = result.data.renders.filter((type) => !platform.has(type));
    if (stolen.length > 0) {
        throw badRequest(
            `${base}/plugin.json says it renders ${stolen.join(", ")}, which the platform does not provide`
        );
    }
    return result.data;
}
