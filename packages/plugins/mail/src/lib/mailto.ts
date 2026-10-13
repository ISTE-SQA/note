import { parseAddresses } from "./compose";

/** A `mailto:` link, as the fields a new draft is started with. */
export interface MailtoFields {
    to: string[];
    cc: string[];
    subject: string;
    body: string;
}

/**
 * Reads a `mailto:` link (RFC 6068) into a new message's fields, or undefined for anything else.
 *
 * `mailto:a@x,b@x?cc=c@x&subject=Hi&body=Line%0Aline` — the addresses before the `?` and any `to=` are
 * the recipients, every value is percent-encoded, and a `+` is a plus sign rather than a space (RFC
 * 6068 §2, unlike a form's query string, so `URLSearchParams` is not used). `bcc` is read and dropped:
 * a draft here has no blind copy, by design (see `mail-draft` in the manifest), and putting those
 * addresses in `cc` would show them to everybody.
 */
export function parseMailto(href: string): MailtoFields | undefined {
    if (!/^mailto:/i.test(href)) {
        return undefined;
    }
    const rest = href.slice("mailto:".length);
    const query = rest.indexOf("?");
    const decode = (value: string): string => {
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    };
    const to = parseAddresses(decode(query < 0 ? rest : rest.slice(0, query)));
    const cc: string[] = [];
    let subject = "";
    let body = "";
    for (const pair of query < 0 ? [] : rest.slice(query + 1).split("&")) {
        const equals = pair.indexOf("=");
        const name = decode(equals < 0 ? pair : pair.slice(0, equals)).toLowerCase();
        const value = equals < 0 ? "" : decode(pair.slice(equals + 1));
        if (name === "to") {
            to.push(...parseAddresses(value));
        } else if (name === "cc") {
            cc.push(...parseAddresses(value));
        } else if (name === "subject") {
            subject = value;
        } else if (name === "body") {
            // Line breaks arrive as %0D%0A, which is a mail's line break and not a document's.
            body = value.replace(/\r\n?/g, "\n");
        }
    }
    const unique = (list: string[]) => [...new Set(list.filter(Boolean))];
    return { to: unique(to), cc: unique(cc), subject, body };
}
