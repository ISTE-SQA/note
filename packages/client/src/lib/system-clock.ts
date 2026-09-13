/**
 * Dates and times written the way this machine writes them, everywhere in the shell and in every plugin.
 *
 * Every date on screen is formatted with the *default* locale — `toLocaleTimeString(undefined, …)`,
 * `new Intl.DateTimeFormat(undefined, …)` — and in a browser that is the right answer, because the
 * browser has already lined it up with the system. The desktop app's renderer has not: it gets the
 * app's display language and nothing else, so a Windows set up with a 24-hour clock showed "7:35 PM"
 * in Note while Chrome, on the same machine, showed "19:35". The desktop app now reads the region and
 * the hour cycle from the operating system (`packages/desktop/src/clock.ts`) and hands them over.
 *
 * **Applied by replacing the default, not by visiting every call site.** There are dozens, across the
 * shell and ten plugins, and a new one written tomorrow would get it wrong again. Plugins run in this
 * same window, so patching `Intl.DateTimeFormat` and the three `Date` methods here reaches all of them.
 * A call that names a locale of its own still gets that locale; only the unspecified default changes.
 *
 * **The language stays the app's; the conventions become the system's.** The shell's words are English,
 * so a German region gives `en-DE` — "13 Sept, 19:35" — rather than a German month beside an English
 * "Yesterday".
 *
 * In a browser, or in a desktop app older than the `clock` field, nothing is patched and the default is
 * what it always was: an app that cannot say is not told a guess.
 */

export interface SystemClock {
    locale?: string;
    hourCycle?: "h12" | "h23";
}

let applied: string | undefined;

/** The locale every date is formatted in: the one {@link applySystemClock} chose, or the browser's. */
export function formattingLocale(): string {
    return applied ?? navigator.language;
}

/**
 * The tag to format with, from the app's language and what the system said. `undefined` when the system
 * said nothing usable.
 */
export function clockLocale(language: string, clock: SystemClock | undefined): string | undefined {
    if (!clock || (!clock.locale && !clock.hourCycle)) {
        return undefined;
    }
    try {
        const own = new Intl.Locale(language);
        const system = clock.locale ? new Intl.Locale(clock.locale) : undefined;
        const region = system?.region ?? own.region;
        return new Intl.Locale(own.language, {
            ...(region ? { region } : {}),
            ...(clock.hourCycle ? { hourCycle: clock.hourCycle } : {})
        }).toString();
    } catch {
        return undefined;
    }
}

type Locales = string | readonly string[] | undefined;

const unspecified = (locales: Locales): boolean =>
    locales === undefined || (Array.isArray(locales) && locales.length === 0);

/** Makes `locale` the default for every date formatted in this window. Once; later calls do nothing. */
export function installDefaultLocale(locale: string): void {
    if (applied) {
        return;
    }
    applied = locale;

    const Native = Intl.DateTimeFormat;
    const Patched = function DateTimeFormat(locales?: Locales, options?: Intl.DateTimeFormatOptions) {
        return new Native(unspecified(locales) ? locale : (locales as string | string[]), options);
    } as unknown as typeof Intl.DateTimeFormat;
    // The same prototype, so `instanceof` and `formatToParts` are exactly what they were.
    Object.defineProperty(Patched, "prototype", { value: Native.prototype });
    Patched.supportedLocalesOf = Native.supportedLocalesOf.bind(Native);
    Intl.DateTimeFormat = Patched;

    for (const name of ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const) {
        const native = Date.prototype[name] as (this: Date, locales?: Locales, options?: object) => string;
        Object.defineProperty(Date.prototype, name, {
            configurable: true,
            writable: true,
            value(this: Date, locales?: Locales, options?: Intl.DateTimeFormatOptions): string {
                return native.call(this, unspecified(locales) ? locale : locales, options);
            }
        });
    }
}

/** Reads the desktop app's answer off the bridge and applies it. A no-op in a browser. */
export function applySystemClock(): void {
    const clock = (globalThis as { note?: { clock?: SystemClock } }).note?.clock;
    const locale = clockLocale(navigator.language, clock);
    if (locale) {
        installDefaultLocale(locale);
    }
}
