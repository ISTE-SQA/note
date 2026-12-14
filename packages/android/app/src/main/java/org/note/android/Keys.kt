package org.note.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * What the Android keystore holds for this app (ADR 0211), and the two keys it protects.
 *
 * The keystore key never leaves the keystore — on most phones it lives in secure hardware — so it is
 * used only to wrap: **the data key**, which the Node seals the session and the copy's key with
 * (what Electron's `safeStorage` does on a desktop), and **the account's push key**,
 * which opens the notifications Google relays. Both are stored wrapped in the app's private
 * preferences, so a copied data directory is ciphertext without this phone.
 */
object Keys {
    private const val ALIAS = "note-wrap"
    private const val PREFS = "note-keys"

    private fun wrappingKey(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    private fun wrap(plain: ByteArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey())
        return Base64.encodeToString(cipher.iv + cipher.doFinal(plain), Base64.NO_WRAP)
    }

    private fun unwrap(wrapped: String): ByteArray {
        val bytes = Base64.decode(wrapped, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, wrappingKey(), GCMParameterSpec(128, bytes, 0, 12))
        return cipher.doFinal(bytes, 12, bytes.size - 12)
    }

    /** The data key, made on first use. A key that no longer unwraps — a restored backup — is replaced. */
    @Synchronized
    fun dataKey(context: Context): ByteArray {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.getString("data", null)?.let { stored ->
            runCatching { return unwrap(stored) }
        }
        val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
        prefs.edit().putString("data", wrap(key)).apply()
        return key
    }

    data class PushKey(val userId: String, val id: String, val secret: ByteArray)

    fun savePushKey(context: Context, key: PushKey) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString("push.user", key.userId)
            .putString("push.id", key.id)
            .putString("push.secret", wrap(key.secret))
            .apply()
    }

    /**
     * Forgets the account's push key: the session it came with has ended (security review 2026-12-14,
     * M8). Committed at once, not applied later — a push may arrive in the next breath, and must find
     * nothing to open it with.
     */
    fun forgetPushKey(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove("push.user")
            .remove("push.id")
            .remove("push.secret")
            .commit()
    }

    fun pushKey(context: Context): PushKey? {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val user = prefs.getString("push.user", null) ?: return null
        val id = prefs.getString("push.id", null) ?: return null
        val secret = prefs.getString("push.secret", null) ?: return null
        return runCatching { PushKey(user, id, unwrap(secret)) }.getOrNull()
    }

    /**
     * Opens a push: `{ v, k, n, c }`, AES-256-GCM with the tag appended and `note-push:v1:<k>` as the
     * additional data — `packages/server/src/push/envelope.ts` is the other half. Null when it is not
     * ours to open: another format, another key, or bytes that do not authenticate.
     */
    fun openPush(context: Context, data: Map<String, String>): String? {
        val key = pushKey(context) ?: return null
        if (data["v"] != "1" || data["k"] != key.id) {
            return null
        }
        return runCatching {
            val nonce = Base64.decode(data["n"], Base64.DEFAULT)
            val body = Base64.decode(data["c"], Base64.DEFAULT)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key.secret, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD("note-push:v1:${key.id}".toByteArray())
            String(cipher.doFinal(body), Charsets.UTF_8)
        }.getOrNull()
    }
}
