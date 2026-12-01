package com.linkdesk.app

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.UserManager
import android.provider.Settings
import android.view.View
import android.view.WindowInsets
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale

const val TAG = "LinkDesk"

/** Signalling server (public PeerJS server, used only as a message relay). */
object Config {
    const val SIG_HOST = "0.peerjs.com"
    const val SIG_KEY = "peerjs"
    const val PREFIX = "linkdesk-"
}

object Prefs {
    private val rnd = SecureRandom()
    @Volatile private var moved = false

    /**
     * Settings live in "device protected" storage so LinkDesk can run (and a paired Mac can
     * reach the phone to unlock it) even right after a restart, before the first unlock.
     */
    private fun sp(c: Context): SharedPreferences {
        val de = c.applicationContext.createDeviceProtectedStorageContext()
        if (!moved) {
            val um = c.getSystemService(UserManager::class.java)
            if (um == null || um.isUserUnlocked) {
                try {
                    val dp = de.getSharedPreferences("linkdesk", Context.MODE_PRIVATE)
                    if (!dp.getBoolean("_de", false)) {
                        de.moveSharedPreferencesFrom(c.applicationContext, "linkdesk")
                        de.getSharedPreferences("linkdesk", Context.MODE_PRIVATE).edit().putBoolean("_de", true).apply()
                    }
                } catch (_: Exception) {}
                moved = true
            }
        }
        return de.getSharedPreferences("linkdesk", Context.MODE_PRIVATE)
    }

    fun deviceId(c: Context): String =
        sp(c).getString("id", null) ?: (100_000_000 + rnd.nextInt(900_000_000)).toString()
            .also { sp(c).edit().putString("id", it).apply() }

    fun pin(c: Context): String =
        sp(c).getString("pin", null) ?: String.format(Locale.US, "%06d", rnd.nextInt(1_000_000))
            .also { sp(c).edit().putString("pin", it).apply() }

    fun setPin(c: Context, v: String) = sp(c).edit().putString("pin", v).apply()

    /** Stable token so the signalling server lets us reclaim our ID after a crash/restart. */
    fun token(c: Context): String =
        sp(c).getString("token", null) ?: randomAlnum(16).also { sp(c).edit().putString("token", it).apply() }

    fun turnUrl(c: Context) = sp(c).getString("turnUrl", "") ?: ""
    fun turnUser(c: Context) = sp(c).getString("turnUser", "") ?: ""
    fun turnPass(c: Context) = sp(c).getString("turnPass", "") ?: ""
    fun setTurn(c: Context, url: String, user: String, pass: String) =
        sp(c).edit().putString("turnUrl", url.trim()).putString("turnUser", user.trim()).putString("turnPass", pass).apply()

    private fun turnUrls(c: Context) = turnUrl(c).split(',').map { it.trim() }.filter { it.isNotEmpty() }

    fun iceServers(c: Context): List<PeerConnection.IceServer> {
        val list = mutableListOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer(),
            // Free relay run by PeerJS — lets phones on mobile data connect without any setup.
            PeerConnection.IceServer.builder(listOf("turn:eu-0.turn.peerjs.com:3478", "turn:us-0.turn.peerjs.com:3478"))
                .setUsername("peerjs").setPassword("peerjsp").createIceServer()
        )
        val urls = turnUrls(c)
        if (urls.isNotEmpty()) {
            list += PeerConnection.IceServer.builder(urls)
                .setUsername(turnUser(c)).setPassword(turnPass(c)).createIceServer()
        }
        return list
    }

    /** TURN servers shared with an authenticated controller, so only this phone needs them set up. */
    fun iceJson(c: Context): JSONArray {
        val arr = JSONArray()
        val urls = turnUrls(c)
        if (urls.isNotEmpty()) {
            arr.put(JSONObject().put("urls", JSONArray(urls)).put("username", turnUser(c)).put("credential", turnPass(c)))
        }
        return arr
    }

    fun flag(c: Context, k: String) = sp(c).getBoolean("f_$k", false)
    fun setFlag(c: Context, k: String) = sp(c).edit().putBoolean("f_$k", true).apply()

    fun firstRunDone(c: Context) = sp(c).getBoolean("firstRun", false)
    fun setFirstRunDone(c: Context) = sp(c).edit().putBoolean("firstRun", true).apply()

    /** Start LinkDesk automatically when the phone turns on. */
    fun alwaysOn(c: Context) = sp(c).getBoolean("alwaysOn", true)
    fun setAlwaysOn(c: Context, v: Boolean) = sp(c).edit().putBoolean("alwaysOn", v).apply()

    /** Let a paired Mac start screen sharing without anyone tapping the phone. */
    fun autoAccept(c: Context) = sp(c).getBoolean("autoAccept", true)
    fun setAutoAccept(c: Context, v: Boolean) = sp(c).edit().putBoolean("autoAccept", v).apply()

    data class Paired(val did: String, val name: String, val key: String, val added: Long)

    fun pairedList(c: Context): List<Paired> {
        val arr = try { JSONArray(sp(c).getString("paired", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Paired(o.optString("did"), o.optString("name"), o.optString("key"), o.optLong("added"))
        }.filter { it.did.isNotBlank() && it.key.isNotBlank() }
    }

    private fun savePaired(c: Context, list: List<Paired>) {
        val arr = JSONArray()
        list.forEach { arr.put(JSONObject().put("did", it.did).put("name", it.name).put("key", it.key).put("added", it.added)) }
        sp(c).edit().putString("paired", arr.toString()).apply()
    }

    /** Remembers a controller (e.g. a Mac) and returns the secret key it should use from now on. */
    fun addPaired(c: Context, did: String, name: String): String {
        val key = randomHex(32)
        savePaired(c, pairedList(c).filter { it.did != did } + Paired(did, name.take(60), key, System.currentTimeMillis()))
        return key
    }

    fun removePaired(c: Context, did: String) = savePaired(c, pairedList(c).filter { it.did != did })
    fun findPaired(c: Context, did: String) = pairedList(c).firstOrNull { it.did == did }
}

fun fmtId(id: String) = id.chunked(3).joinToString(" ")

fun randomAlnum(n: Int): String {
    val chars = "abcdefghijklmnopqrstuvwxyz0123456789"
    val r = SecureRandom()
    return (1..n).map { chars[r.nextInt(chars.length)] }.joinToString("")
}

fun randomHex(bytes: Int): String {
    val b = ByteArray(bytes); SecureRandom().nextBytes(b)
    return b.joinToString("") { "%02x".format(it) }
}

fun sha256Hex(s: String): String =
    MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

fun deviceName(c: Context): String =
    (try { Settings.Global.getString(c.contentResolver, "device_name") } catch (_: Exception) { null })
        ?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}"

/** Pads a view so content never sits under the status / navigation bars or keyboard. */
fun View.padForSystemBars() {
    setOnApplyWindowInsetsListener { v, insets ->
        if (Build.VERSION.SDK_INT >= 30) {
            val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
            v.setPadding(i.left, i.top, i.right, i.bottom)
        } else {
            @Suppress("DEPRECATION")
            v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
        }
        insets
    }
}

open class SdpAdapter : SdpObserver {
    override fun onCreateSuccess(sdp: SessionDescription) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(error: String?) { android.util.Log.w(TAG, "SDP create failed: $error") }
    override fun onSetFailure(error: String?) { android.util.Log.w(TAG, "SDP set failed: $error") }
}
