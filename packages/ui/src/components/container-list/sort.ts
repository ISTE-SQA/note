/** One field a list can be sorted by, as `ListSort` offers it. */
export interface SortField {
    label: string;
    /** What ascending does to this field, in words: "A to Z", "Oldest first". */
    asc: string;
    desc: string;
}
