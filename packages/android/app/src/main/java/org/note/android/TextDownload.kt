package org.note.android

import android.content.ContentValues
import android.content.Context
import android.provider.MediaStore

/**
 * A file the shell made itself, saved into Downloads: `note.saveFile` (`bridge.js`).
 *
 * The shell's ordinary way to hand over something it built — an `<a download>` on a `blob:` URL — goes
 * nowhere in a WebView: the download listener is given the `blob:` URL, which neither the download
 * manager nor [LocalDownload] can read, because only the page that minted it can. So "Download" under
 * Settings → Notifications did nothing at all (reported 2026-10-15). The shell passes the text instead.
 *
 * Small text only — it crosses the JavaScript bridge as one string. Written pending and published
 * whole, like [LocalDownload.copy], so a failure leaves nothing half-written behind.
 */
object TextDownload {
    /** The name MediaStore stored it under, which differs from [name] when that was taken. */
    fun save(context: Context, name: String, mime: String, text: String): String {
        val resolver = context.contentResolver
        val item = resolver.insert(
            MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
        ) ?: error("Downloads refused the file")
        try {
            resolver.openOutputStream(item).use { stream ->
                (stream ?: error("Downloads gave no stream")).write(text.toByteArray(Charsets.UTF_8))
            }
            resolver.update(item, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
        } catch (failure: Exception) {
            runCatching { resolver.delete(item, null, null) }
            throw failure
        }
        return resolver.query(item, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: name
    }
}
