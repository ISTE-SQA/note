import { ref, type Ref } from "vue";

/**
 * Which settings section is open, and whether the dialog is (Note.md §6.4).
 *
 * It is module state rather than props on the shell because the dialog has more than one door: the
 * header button today, the command palette and a plugin asking to show its own section in Milestone
 * 5. All of them need to name a section, and none of them should have to reach the component.
 */

export const settingsSections = [
    "general",
    "notifications",
    "trash",
    "storage",
    "downloads",
    "account",
    "tokens",
    "plugins",
    "admin"
] as const;
export type SettingsSection = (typeof settingsSections)[number];

export const settingsOpen: Ref<boolean> = ref(false);
export const settingsSection: Ref<SettingsSection> = ref("general");

/** Opens the settings dialog on a section — the one door every caller uses, whoever it is. */
export function openSettings(section: SettingsSection = "general"): void {
    settingsSection.value = section;
    settingsOpen.value = true;
}
