import { ApiRequestError } from "@/lib/api";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { toast } from "vue-sonner";

/**
 * Logs a failed request under `message` and puts it in front of the person as a toast: the offline
 * sentence when the failure is one, `message` with the platform's own message as its description
 * otherwise.
 */
export function reportFailure(message: string, error: unknown): void {
    logger.warn(message, error);
    /*
     * An offline failure gets the words the app wrote for it, and the line about whether waiting
     * helps (`describeFailure`). Everything else keeps the platform's own message. Before the
     * envelope was fixed both arrived here as `Request failed with 503`, so a toast reporting a
     * container that would not load said the same thing whether the copy was mid-pass, whether the
     * route needs the server, or whether something was actually broken.
     */
    const offline = describeFailure(error);
    if (offline) {
        toast.error(offline.headline, offline.detail ? { description: offline.detail } : undefined);
        return;
    }
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
