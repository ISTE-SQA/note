import type { PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import { ImapMailProvider } from "../imap.js";
import type { MirrorDeps } from "../mirror.js";
import { readSettings, type MailAccountSettings, type MailProvider } from "../provider.js";

/**
 * Reaching an account's mail server: its settings, read with its secrets, and a connection made from
 * them — the fake mailbox a test injects, or IMAP.
 *
 * A module of its own because the pass, the import, a move and a draft save all start here.
 */

/**
 * The account's container and its settings, read with its secrets; not yet checked for being configured.
 *
 * **Throws for a container that is not a `mail-account`.** Every connection this plugin makes starts
 * here, and only an account's config is the owner's alone (it declares a secret); a folder's is
 * written by anybody with `edit` on it. Read as an account, a folder given `host`, `port` and
 * `username` had the service mirror a server the grantee chose into the owner's tree, firing
 * `mail.received` as the owner (security review 2026-12-14, M5).
 */
export async function accountSettings(
    client: PluginServiceClient,
    accountId: string
): Promise<{ account: Container; settings: MailAccountSettings }> {
    const account = await client.getContainer(accountId);
    if (account.type !== "mail-account") {
        throw new Error(`${accountId} is not a mail account`);
    }
    const secrets = await client.getSecrets(accountId);
    return { account, settings: readSettings(configOf(account), secrets) };
}

/** A connection to the account's server, or nothing for an account that is not configured yet. */
export async function providerFor(
    deps: MirrorDeps,
    accountId: string
): Promise<{ provider: MailProvider; settings: ReturnType<typeof readSettings> } | undefined> {
    const { settings } = await accountSettings(deps.client, accountId);
    if (!settings.host || !settings.username) {
        return undefined;
    }
    return { provider: deps.connect?.(settings) ?? new ImapMailProvider(settings), settings };
}
