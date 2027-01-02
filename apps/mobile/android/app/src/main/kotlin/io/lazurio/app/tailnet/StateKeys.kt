package io.lazurio.app.tailnet

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The key that seals a node's state (docs/adr/0003), itself kept only sealed by a key that never
 * leaves the Android Keystore. Without that key the file is useless, so a copy of the app's data on
 * another phone is no way into the network.
 */
class StateKeys(private val file: File) {
    /** Whether this phone ever had a node. */
    val exists: Boolean
        get() = file.exists()

    /** The key, made on the first use. A key that cannot be opened is an error and never replaced. */
    @Throws(GeneralSecurityException::class, IOException::class)
    fun open(): ByteArray {
        if (file.exists()) {
            val sealed = file.readBytes()
            if (sealed.size <= IV_BYTES) throw IOException("the sealed key is cut short")
            val cipher = Cipher.getInstance(TRANSFORMATION)
            val iv = GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES)
            cipher.init(Cipher.DECRYPT_MODE, wrappingKey(), iv)
            return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
        }
        val key = ByteArray(KEY_BYTES).also(SecureRandom()::nextBytes)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey())
        // Whole or not at all: a half-written key would lock the phone out of its own node.
        val fresh = File(file.path + ".new")
        fresh.outputStream().use {
            it.write(cipher.iv + cipher.doFinal(key))
            it.fd.sync()
        }
        if (!fresh.renameTo(file)) throw IOException("cannot keep the sealed key")
        return key
    }

    private fun wrappingKey(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (store.getKey(ALIAS, null) as SecretKey?)?.let {
            return it
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, purposes)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_BYTES * 8)
                .build()
        )
        return generator.generateKey()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "lazurio-tailnet-state"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val KEY_BYTES = 32
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
