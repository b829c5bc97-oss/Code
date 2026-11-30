package com.linkdesk.app

import android.app.ActivityOptions
import android.app.Notification
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Reads the phone's notifications so they can appear on the Mac, and performs
 * replies / button presses / opening on the Mac's behalf.
 */
class NotifService : NotificationListenerService() {

    companion object {
        @Volatile var instance: NotifService? = null
            private set

        fun isEnabled(ctx: Context): Boolean {
            val s = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners") ?: return false
            val me = ComponentName(ctx, NotifService::class.java)
            return s.split(':').any { ComponentName.unflattenFromString(it) == me }
        }

        private val SKIP_PACKAGES = setOf("android", "com.android.systemui", "com.android.providers.downloads")
        private val ANSWER = Regex("answer|accept|pick up", RegexOption.IGNORE_CASE)
        private val DECLINE = Regex("decline|reject|end|hang ?up|dismiss call", RegexOption.IGNORE_CASE)
    }

    private val main = Handler(Looper.getMainLooper())
    private val iconCache = HashMap<String, String>()
    private val labelCache = HashMap<String, String>()

    /** Key and caller name of the current call notification, if any. */
    @Volatile var callKey: String? = null
        private set
    @Volatile var callName: String? = null
        private set

    override fun onListenerConnected() {
        instance = this
        try { activeNotifications?.forEach { trackCall(it) } } catch (_: Exception) {}
    }

    override fun onListenerDisconnected() { instance = null }
    override fun onDestroy() { instance = null; super.onDestroy() }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        trackCall(sbn)
        val j = toJson(sbn) ?: return
        main.post { HostService.instance?.onPhoneNotification(j) }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        if (sbn.key == callKey) { callKey = null; callName = null }
        val key = sbn.key
        main.post { HostService.instance?.onPhoneNotificationRemoved(key) }
    }

    private fun trackCall(sbn: StatusBarNotification) {
        if (sbn.notification.category == Notification.CATEGORY_CALL) {
            callKey = sbn.key
            callName = sbn.notification.extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        }
    }

    // ------------------------------------------------------------------ serialise

    private fun appLabel(pkg: String): String = labelCache.getOrPut(pkg) {
        try { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() } catch (_: Exception) { pkg }
    }

    private fun appIcon(pkg: String): String = iconCache.getOrPut(pkg) {
        try {
            val d = packageManager.getApplicationIcon(pkg)
            val size = 64
            val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val c = Canvas(bmp)
            d.setBounds(0, 0, size, size)
            d.draw(c)
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) { "" }
    }

    fun toJson(sbn: StatusBarNotification): JSONObject? {
        val pkg = sbn.packageName
        if (pkg == packageName || pkg in SKIP_PACKAGES) return null
        val n = sbn.notification
        val isCall = n.category == Notification.CATEGORY_CALL
        if ((n.flags and Notification.FLAG_GROUP_SUMMARY) != 0 && !isCall) return null
        if ((n.flags and Notification.FLAG_ONGOING_EVENT) != 0 && !isCall) return null
        val ex = n.extras ?: Bundle()
        val title = (ex.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE) ?: ex.getCharSequence(Notification.EXTRA_TITLE))?.toString() ?: ""
        var text = (ex.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: ex.getCharSequence(Notification.EXTRA_TEXT))?.toString() ?: ""
        val msgs = try {
            @Suppress("DEPRECATION")
            ex.getParcelableArray(Notification.EXTRA_MESSAGES)
        } catch (_: Exception) { null }
        if (!msgs.isNullOrEmpty()) {
            text = msgs.takeLast(4).mapNotNull { p ->
                val b = p as? Bundle ?: return@mapNotNull null
                val t = b.getCharSequence("text")?.toString() ?: return@mapNotNull null
                val who = b.getCharSequence("sender")?.toString()
                if (!who.isNullOrBlank() && who != title) "$who: $t" else t
            }.joinToString("\n").ifBlank { text }
        }
        if (title.isBlank() && text.isBlank()) return null
        val actions = JSONArray()
        var canReply = false
        n.actions?.forEachIndexed { i, a ->
            val reply = a.remoteInputs?.any { it.allowFreeFormInput } == true
            if (reply) canReply = true
            actions.put(JSONObject().put("i", i).put("title", a.title?.toString() ?: "").put("reply", reply))
        }
        return JSONObject()
            .put("t", "notif")
            .put("key", sbn.key)
            .put("pkg", pkg)
            .put("app", appLabel(pkg))
            .put("icon", appIcon(pkg))
            .put("title", title.take(200))
            .put("text", text.take(1500))
            .put("time", sbn.postTime)
            .put("call", isCall)
            .put("reply", canReply)
            .put("actions", actions)
    }

    fun snapshot(): JSONArray {
        val arr = JSONArray()
        try {
            activeNotifications?.sortedByDescending { it.postTime }?.take(60)?.forEach { sbn -> toJson(sbn)?.let { arr.put(it) } }
        } catch (t: Throwable) { Log.w(TAG, "snapshot", t) }
        return arr
    }

    // ------------------------------------------------------------------ actions from the Mac

    private fun find(key: String): StatusBarNotification? =
        try { activeNotifications?.firstOrNull { it.key == key } } catch (_: Exception) { null }

    fun reply(key: String, text: String): Boolean {
        val sbn = find(key) ?: return false
        val action = sbn.notification.actions?.firstOrNull { a -> a.remoteInputs?.any { it.allowFreeFormInput } == true } ?: return false
        return try {
            val intent = Intent()
            val results = Bundle()
            action.remoteInputs.forEach { results.putCharSequence(it.resultKey, text) }
            RemoteInput.addResultsToIntent(action.remoteInputs, intent, results)
            if (Build.VERSION.SDK_INT >= 28) RemoteInput.setResultsSource(intent, RemoteInput.SOURCE_FREE_FORM_INPUT)
            action.actionIntent.send(this, 0, intent)
            true
        } catch (t: Throwable) { Log.w(TAG, "reply", t); false }
    }

    fun action(key: String, index: Int): Boolean {
        val sbn = find(key) ?: return false
        val a = sbn.notification.actions?.getOrNull(index) ?: return false
        return sendPending(a.actionIntent)
    }

    fun open(key: String): Boolean {
        val sbn = find(key) ?: return false
        val pi = sbn.notification.contentIntent ?: return launchApp(sbn.packageName)
        return sendPending(pi) || launchApp(sbn.packageName)
    }

    fun dismiss(key: String) { try { cancelNotification(key) } catch (_: Exception) {} }

    /** Presses Answer / Decline on the current call notification. */
    fun callButton(answer: Boolean): Boolean {
        val key = callKey ?: return false
        val sbn = find(key) ?: return false
        val re = if (answer) ANSWER else DECLINE
        val a = sbn.notification.actions?.firstOrNull { re.containsMatchIn(it.title?.toString() ?: "") } ?: return false
        return sendPending(a.actionIntent)
    }

    private fun sendPending(pi: PendingIntent?): Boolean {
        pi ?: return false
        return try {
            if (Build.VERSION.SDK_INT >= 34) {
                val opts = ActivityOptions.makeBasic()
                    .setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED)
                pi.send(this, 0, null, null, null, null, opts.toBundle())
            } else pi.send()
            true
        } catch (t: Throwable) { Log.w(TAG, "pending intent", t); false }
    }

    private fun launchApp(pkg: String): Boolean {
        val i = packageManager.getLaunchIntentForPackage(pkg) ?: return false
        return try { startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true } catch (_: Exception) { false }
    }
}
