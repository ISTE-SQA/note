/** Whether an `If-None-Match` names this entity tag, by the weak comparison RFC 9110 prescribes for it. */
export function matchesEtag(header: string, etag: string): boolean {
    const bare = (tag: string) => tag.trim().replace(/^W\//, "");
    const wanted = bare(etag);
    return header.split(",").some((tag) => tag.trim() === "*" || bare(tag) === wanted);
}
