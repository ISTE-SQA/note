/**
 * The two things about a calendar that are the locale's business and not the component's.
 */

/**
 * Which day the week starts on, as a JavaScript day number (0 = Sunday).
 *
 * `Intl.Locale.getWeekInfo` knows this for every locale the browser ships, so the alternative — a
 * constant Monday, or a list of countries in this file — would be a worse copy of data the platform
 * is already carrying. It is recent enough to need a fallback, and Monday is the right one: the
 * platform's users are in Germany (`Note.md` §7.6's Exchange host is a German university), and a
 * calendar that starts the week on Sunday there reads as somebody else's product.
 */
export function weekStartsOn(locale: string): number {
    try {
        const info = (
            new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => { firstDay: number } }
        ).getWeekInfo?.();
        if (info) {
            // Intl counts Monday as 1 and Sunday as 7; JavaScript counts Sunday as 0.
            return info.firstDay % 7;
        }
    } catch {
        // An unparseable locale is not a reason to fail to draw a month.
    }
    return 1;
}

/** Whether the locale writes times as 1–12 with am/pm, which the hour gutter has to follow. */
export function usesTwelveHourClock(locale: string): boolean {
    try {
        return new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 ?? false;
    } catch {
        return false;
    }
}
