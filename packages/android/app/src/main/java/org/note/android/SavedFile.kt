package org.note.android

import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import java.net.URLDecoder

/**
 * The name and type a download is saved under.
 *
 * Not `URLUtil.guessFileName`, which got both wrong for every file the platform serves (reported
 * 2026-10-06, a `.pptx` saved as `content.bin`):
 *
 * - **The name.** Its parser wants `attachment; filename="…"` with nothing after it, and the platform
 *   sends `filename*` after `filename` for the real, UTF-8 name (RFC 6266,
 *   `blobContentDisposition` in `@note/protocol`). So it found no name and fell back to the URL's
 *   last segment, which for every blob is `content`.
 * - **The extension.** The platform serves anything a browser should not render as
 *   `application/octet-stream`, on purpose, and `guessFileName` replaces an extension that disagrees
 *   with the type by the type's own — so even a header it could read would have saved `Deck.bin`.
 *
 * So the header is read here, `filename*` first, and the type the download manager is told is the
 * one the name says whenever the server only said "bytes": that is what lets the phone open the file
 * in the app that reads it rather than offering nothing.
 */
object SavedFile {
    private val extended = Regex("""(?:^|;)\s*filename\*\s*=\s*([^';]*)'[^';]*'([^;]+)""", RegexOption.IGNORE_CASE)
    private val quoted = Regex("""(?:^|;)\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"""", RegexOption.IGNORE_CASE)
    private val bare = Regex("""(?:^|;)\s*filename\s*=\s*([^";]+)""", RegexOption.IGNORE_CASE)
    private val escaped = Regex("""\\(.)""")

    private const val BYTES = "application/octet-stream"

    fun name(url: String, disposition: String?, mime: String?): String =
        disposition?.let(::fromDisposition) ?: URLUtil.guessFileName(url, disposition, mime)

    fun type(name: String, mime: String?): String {
        val given = mime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        if (given.isNotEmpty() && given != BYTES) {
            return given
        }
        val extension = name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: BYTES
    }

    private fun fromDisposition(header: String): String? {
        val name = extended.find(header)?.let { decode(it.groupValues[1], it.groupValues[2].trim()) }
            ?: quoted.find(header)?.groupValues?.get(1)?.let { escaped.replace(it, "$1") }
            ?: bare.find(header)?.groupValues?.get(1)?.trim()
        return name?.let(::safe)
    }

    private fun decode(charset: String, value: String): String? =
        runCatching { URLDecoder.decode(value.replace("+", "%2B"), charset.trim().ifEmpty { "UTF-8" }) }.getOrNull()

    /**
     * A name, never a path: it goes straight into `setDestinationInExternalPublicDir`, and a header is
     * the server's to write. No directories, no control characters, no leading dots — which is also
     * what keeps `..` from being a name.
     */
    private fun safe(name: String): String? =
        name.substringAfterLast('/')
            .substringAfterLast('\\')
            .filter { it >= ' ' && it != '\u007f' }
            .trim()
            .trimStart('.')
            .ifEmpty { null }
}
