/**
 * Turning a snippet into something that can be rendered without `v-html`.
 *
 * Moved to `@note/ui/lib/snippet` when a **plugin** needed it: a chat message's search row is drawn by
 * the chat plugin (ADR 0059), which means the rule about never parsing a snippet as markup has to hold
 * inside a plugin bundle as well as here, and a rule that exists twice is a rule that will hold in one
 * place. Re-exported rather than re-pointed at every call site, because this path is what the shell
 * calls it and there is nothing to gain from renaming it.
 */

export { decodeEntities, parseSnippet, type SnippetSegment } from "@note/ui/lib/snippet";
