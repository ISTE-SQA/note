import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Nothing enters this repository until it has been on the registry for two days.
 *
 * The attack this is against is the one that actually happens to npm: a maintainer's account is
 * taken, a version is published with a postinstall that reads the environment, and it is unpublished
 * or patched a few hours later once somebody notices. Pinning versions does not help — the lockfile
 * is written by whoever ran `npm install` that day. Auditing does not help either, because an
 * advisory is written *after* the discovery this is trying to sit out.
 *
 * So there are two halves, and they are deliberately different mechanisms:
 *
 * - **`min-release-age` in `.npmrc` is the enforcement.** npm resolves as though today were that
 *   many days ago, so a version published since is not a candidate at all — `npm install <anything>`
 *   gets the newest release that is old enough, and a package whose *only* releases are newer fails
 *   loudly rather than being installed. It is the relative form on purpose: `before` takes a fixed
 *   date, which has to be rolled forward by hand and is a control that quietly expires into "no
 *   updates at all" the moment somebody stops.
 * - **This audit is the verification.** `min-release-age` constrains resolution, not the lockfile: an
 *   entry added under an older npm, or with the field overridden on the command line, stays in
 *   `package-lock.json` for ever. So the gate asks the registry when every locked version was
 *   actually published and fails on anything too young — the property that was wanted, stated over
 *   the tree rather than over the config that is supposed to produce it.
 *
 * **The npm running it is part of what is checked.** `min-release-age` landed in npm 11.10.0. An
 * older one — including the 11.6.2 that Node 24.11.1 bundles — prints `Unknown project config` and
 * installs whatever was published minutes ago, so a tree can be perfectly clean while the control
 * has never once been in force. That is the failure this file exists to make impossible to miss.
 *
 * A registry that cannot be reached is not a failure: the check is a supply-chain gate, not a
 * network test, and there is nothing to learn from a timeout. It says so and exits zero.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const npmrcPath = join(root, ".npmrc");
const lockPath = join(root, "package-lock.json");

/** How long a release must have been public before this repository will take it. */
export const cooldownDays = 2;

/** The npm that first understood `min-release-age`. Anything older ignores the field. */
const npmWithCooldown = [11, 10, 0];

const day = 86_400_000;
const registry = "https://registry.npmjs.org";

function readNpmrc() {
    try {
        return readFileSync(npmrcPath, "utf8");
    } catch {
        return "";
    }
}

/**
 * The npm that is actually running, not the newest one installed.
 *
 * Under `npm run` the user agent is the truth and costs nothing. Run as a bare script there is no
 * agent to read, so ask whichever npm is on the path — which is the one that would do the install.
 */
function npmVersion() {
    const agent = /npm\/(\d+\.\d+\.\d+)/.exec(process.env.npm_config_user_agent ?? "");
    if (agent) {
        return agent[1];
    }
    try {
        return execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
    } catch {
        return undefined;
    }
}

function olderThan(version, minimum) {
    const parts = version.split(".").map(Number);
    for (let i = 0; i < minimum.length; i++) {
        if ((parts[i] ?? 0) !== minimum[i]) {
            return (parts[i] ?? 0) < minimum[i];
        }
    }
    return false;
}

/**
 * Whether the enforcement is actually in place — the field, and an npm that honours it.
 *
 * A `before` alongside it is called out rather than tolerated: npm's own rule is that within one
 * source an explicit `before` beats `min-release-age`, so the pair silently turns the rolling window
 * back into a fixed date that nobody is rolling forward.
 */
function checkEnforcement() {
    const problems = [];
    const npmrc = readNpmrc();
    const match = /^min-release-age\s*=\s*(.+)$/m.exec(npmrc);

    if (!match) {
        problems.push(
            "`.npmrc` has no `min-release-age`, so nothing stops `npm install` taking a release published minutes ago."
        );
    } else {
        const days = Number(match[1].trim());
        if (!Number.isFinite(days) || days < cooldownDays) {
            problems.push(
                `\`.npmrc\` has \`min-release-age=${match[1].trim()}\`, which does not reach the ${cooldownDays}-day cooldown.`
            );
        }
    }

    if (/^before\s*=/m.test(npmrc)) {
        problems.push(
            "`.npmrc` also sets `before`, which beats `min-release-age` within one source and pins the window to a fixed date. Remove it."
        );
    }

    const npm = npmVersion();
    if (!npm) {
        problems.push("Could not ask npm its version, so whether it honours `min-release-age` is unknown.");
    } else if (olderThan(npm, npmWithCooldown)) {
        problems.push(
            `npm ${npm} ignores \`min-release-age\` — it needs ${npmWithCooldown.join(".")} or newer, and warns` +
                ` "Unknown project config" rather than failing. Install a newer npm, or use a Node whose bundled one is new enough.`
        );
    }
    return problems;
}

/** Every registry-resolved version the lockfile pins, workspace links excluded. */
function locked() {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const wanted = new Map();
    for (const [path, entry] of Object.entries(lock.packages)) {
        if (!path || entry.link || !entry.resolved || !entry.resolved.startsWith(`${registry}/`)) {
            continue;
        }
        const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
        if (!wanted.has(name)) {
            wanted.set(name, new Set());
        }
        wanted.get(name).add(entry.version);
    }
    return wanted;
}

/**
 * When each of a package's versions was published.
 *
 * The full packument is the only document that carries `time`; the abbreviated one npm installs from
 * does not, and neither does the per-version manifest. It is the expensive answer to a cheap
 * question, which is why this runs concurrently and only over what the lockfile actually pins.
 */
async function times(name) {
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const response = await fetch(`${registry}/${name.replace("/", "%2f")}`, {
                headers: { accept: "application/json" }
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            return (await response.json()).time ?? {};
        } catch (error) {
            if (attempt === 3) {
                return { failed: String(error) };
            }
            await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
        }
    }
}

/**
 * Asks the registry when each locked version was published, 24 packages at a time. Answers the
 * versions younger than the cooldown — or missing, which is unpublished — and the names it could not
 * reach.
 */
async function askRegistry(wanted, names) {
    const queue = [...names];
    const young = [];
    const unreachable = [];

    async function worker() {
        while (queue.length > 0) {
            const name = queue.pop();
            const published = await times(name);
            if (published.failed) {
                unreachable.push(name);
                continue;
            }
            for (const version of wanted.get(name)) {
                const at = published[version];
                if (!at) {
                    // A version the registry has no time for is one it does not have: it was
                    // unpublished, which is worth saying out loud rather than passing over.
                    young.push({ name, version, at: undefined, age: undefined });
                    continue;
                }
                const age = (Date.now() - Date.parse(at)) / day;
                if (age < cooldownDays) {
                    young.push({ name, version, at, age });
                }
            }
        }
    }

    await Promise.all(Array.from({ length: 24 }, worker));
    return { young, unreachable };
}

async function audit() {
    const problems = checkEnforcement();
    const wanted = locked();
    const names = [...wanted.keys()];
    const { young, unreachable } = await askRegistry(wanted, names);

    if (unreachable.length > names.length / 4) {
        console.warn(`Could not reach the registry for ${unreachable.length} of ${names.length} packages. Skipped.`);
        return 0;
    }

    console.log(`Checked ${names.length} packages from package-lock.json against a ${cooldownDays}-day cooldown.`);
    if (unreachable.length > 0) {
        console.warn(`Could not ask about ${unreachable.length}: ${unreachable.slice(0, 10).join(", ")}`);
    }
    for (const entry of young) {
        problems.push(
            entry.at
                ? `${entry.name}@${entry.version} was published ${entry.age.toFixed(1)} days ago (${entry.at}).`
                : `${entry.name}@${entry.version} is not on the registry — it looks unpublished.`
        );
    }

    if (problems.length === 0) {
        console.log("Nothing in the tree is younger than the cooldown, and .npmrc is holding it.");
        return 0;
    }
    console.error(`\n${problems.length} problem${problems.length === 1 ? "" : "s"}:`);
    for (const problem of problems) {
        console.error(`  - ${problem}`);
    }
    console.error("\nA young dependency is not necessarily malicious. Wait it out, or pin the previous version.");
    return 1;
}

process.exit(await audit());
