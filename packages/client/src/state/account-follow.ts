import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { api, rememberUser } from "@/state/auth";
import { watch } from "vue";

/**
 * **The account, kept as the server has it** (2026-12-14).
 *
 * A window held the user it signed in with — settings, favourites, profile — until it wrote something
 * itself. Favourites added on the phone never appeared on the laptop, and the laptop's next favourite
 * **overwrote** them: the list is one setting, written whole from what this window believed it was.
 *
 * Read again when the server says another window changed it (`notify/userChanged`), and after a
 * reconnect, which is when such a frame may have gone nowhere. One read at a time; a failure is the
 * account as it was, which is what this window had anyway.
 *
 * Started by the shell once there is a session; the returned function stops it.
 */
export function followAccount(): () => void {
    let reading: Promise<void> | undefined;
    const reread = (): void => {
        if (connection.scope.value) {
            // A render token's socket has no account to read.
            return;
        }
        reading ??= api
            .getMe()
            .then(rememberUser)
            .catch((error: unknown) => logger.debug("could not read the account again", error))
            .finally(() => {
                reading = undefined;
            });
    };

    const stopFrames = connection.on((message) => {
        if (message.channel === "notify" && message.type === "userChanged") {
            reread();
        }
    });

    // The first `open` is the connection this window signed in on, and the user it holds is that one.
    let connected = connection.state.value === "open";
    const stopState = watch(connection.state, (state, previous) => {
        if (state !== "open" || previous === "open") {
            return;
        }
        if (connected) {
            reread();
        }
        connected = true;
    });

    return () => {
        stopFrames();
        stopState();
    };
}
