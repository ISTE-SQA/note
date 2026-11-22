import { logger } from "@/lib/logger";
import type { CommandRegistry } from "@note/plugin-api";
import { computed, reactive, type ComputedRef } from "vue";

/**
 * The command palette's backing store. The palette itself is Milestone 5; the registry exists now
 * because `PluginContext.commands` is part of the frozen plugin contract and a plugin that registers
 * a command on `activate` must not have to care when the UI that shows it appears.
 *
 * Registrations are owned by the plugin that made them: unloading a plugin drops its commands, or a
 * disabled plugin would keep an entry in the palette that runs code no longer on the page.
 */

export interface ShellCommand {
    id: string;
    label: string;
    icon?: string;
    /** Keys the owner consumes. Global shortcuts stay on the capture phase regardless (§2.4.4). */
    keys?: string[];
    /** The plugin that registered it, or `"shell"` for the shell's own entries. */
    ownerId: string;
    run(): void | Promise<void>;
}

const registered = reactive(new Map<string, ShellCommand>());

/** Every registered command, the shell's and each loaded plugin's, for the palette to list. */
export const commands: ComputedRef<ShellCommand[]> = computed(() => [...registered.values()]);

/** The `CommandRegistry` handed to one plugin. Every entry it adds is tagged with the plugin's id. */
export function createCommandRegistry(ownerId: string): CommandRegistry {
    return {
        register(command) {
            const key = `${ownerId}:${command.id}`;
            if (registered.has(key)) {
                logger.warn("command re-registered", key);
            }
            registered.set(key, { ...command, ownerId });
            return () => {
                registered.delete(key);
            };
        }
    };
}

/** Drops everything a plugin registered. Called on unload, upgrade and disable. */
export function unregisterCommandsOf(ownerId: string): void {
    for (const [key, command] of registered) {
        if (command.ownerId === ownerId) {
            registered.delete(key);
        }
    }
}
