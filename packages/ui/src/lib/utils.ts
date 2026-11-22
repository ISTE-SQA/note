import type { ClassValue } from "clsx";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Joins class values (`clsx`) and lets a later Tailwind utility override a conflicting earlier one
 * (`tailwind-merge`) — so a caller's `class` beats a component's default.
 */
export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}
