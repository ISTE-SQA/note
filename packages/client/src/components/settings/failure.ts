import { logger } from "@/lib/logger";
import { toast } from "vue-sonner";

/** What a caught value says about itself: an error's message, and anything else as a string. */
export function messageOf(caught: unknown): string {
    return caught instanceof Error ? caught.message : String(caught);
}

/** A settings action that failed: logged as `logMessage`, and toasted as `title` with the error's own words. */
export function reportFailure(logMessage: string, title: string, caught: unknown): void {
    logger.warn(logMessage, caught);
    toast.error(title, {
        description: messageOf(caught)
    });
}
