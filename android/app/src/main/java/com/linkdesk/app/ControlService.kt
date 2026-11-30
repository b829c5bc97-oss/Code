package com.linkdesk.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Path
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject

/**
 * Performs taps, swipes, system buttons and typing on behalf of a remote controller.
 * Only acts on messages delivered by [HostService] from a PIN-authorised session.
 */
class ControlService : AccessibilityService() {

    companion object {
        @Volatile var instance: ControlService? = null
            private set

        fun isEnabled(ctx: Context): Boolean {
            val s = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
            val me = ComponentName(ctx, ControlService::class.java)
            return s.split(':').any { ComponentName.unflattenFromString(it) == me }
        }
    }

    override fun onServiceConnected() { instance = this }
    override fun onUnbind(intent: Intent?): Boolean { instance = null; return super.onUnbind(intent) }
    override fun onDestroy() { instance = null; super.onDestroy() }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    /** @return false if the action could not be done (e.g. no text box focused). */
    fun handle(m: JSONObject): Boolean = when (m.optString("t")) {
        "tap" -> { press(m.optDouble("x"), m.optDouble("y"), 60); true }
        "long" -> { press(m.optDouble("x"), m.optDouble("y"), m.optLong("d", 700).coerceIn(550, 3000)); true }
        "swipe" -> { swipe(m); true }
        "key" -> key(m.optString("k"))
        "text" -> typeText(m.optString("s"))
        "bksp" -> backspace()
        "enter" -> enter()
        else -> true
    }

    // ------------------------------------------------------------ gestures

    @Suppress("DEPRECATION")
    private fun screen(): Pair<Int, Int> {
        val dm = DisplayMetrics()
        getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(dm)
        return dm.widthPixels to dm.heightPixels
    }

    private fun toPx(nx: Double, ny: Double, w: Int, h: Int): Pair<Float, Float> {
        val x = (if (nx.isNaN()) 0.5 else nx).coerceIn(0.0, 1.0) * (w - 1)
        val y = (if (ny.isNaN()) 0.5 else ny).coerceIn(0.0, 1.0) * (h - 1)
        return x.toFloat() to y.toFloat()
    }

    private fun press(nx: Double, ny: Double, durationMs: Long) {
        val (w, h) = screen()
        val (x, y) = toPx(nx, ny, w, h)
        val p = Path().apply { moveTo(x, y); lineTo(x + 1f, y) }
        dispatch(p, durationMs)
    }

    private fun swipe(m: JSONObject) {
        val pts = m.optJSONArray("pts") ?: return
        if (pts.length() < 2) return
        val (w, h) = screen()
        val p = Path()
        for (i in 0 until pts.length()) {
            val pt = pts.optJSONArray(i) ?: continue
            val (x, y) = toPx(pt.optDouble(0), pt.optDouble(1), w, h)
            if (i == 0) p.moveTo(x, y) else p.lineTo(x, y)
        }
        dispatch(p, m.optLong("d", 300).coerceIn(50, 5000))
    }

    private fun dispatch(path: Path, durationMs: Long) {
        try {
            val g = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
                .build()
            dispatchGesture(g, null, null)
        } catch (t: Throwable) {
            android.util.Log.w(TAG, "gesture failed", t)
        }
    }

    private fun key(k: String): Boolean {
        val action = when (k) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifs" -> GLOBAL_ACTION_NOTIFICATIONS
            "quick" -> GLOBAL_ACTION_QUICK_SETTINGS
            "power" -> GLOBAL_ACTION_POWER_DIALOG
            "lock" -> if (Build.VERSION.SDK_INT >= 28) GLOBAL_ACTION_LOCK_SCREEN else return false
            "shot" -> if (Build.VERSION.SDK_INT >= 28) GLOBAL_ACTION_TAKE_SCREENSHOT else return false
            else -> return false
        }
        return performGlobalAction(action)
    }

    // ------------------------------------------------------------ typing

    private fun focusedInput(): AccessibilityNodeInfo? {
        val n = findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        return n?.takeIf { it.isEditable }
    }

    private data class TextState(val text: String, val start: Int, val end: Int)

    private fun current(node: AccessibilityNodeInfo): TextState {
        val showingHint = Build.VERSION.SDK_INT >= 26 && node.isShowingHintText
        val cur = if (showingHint) "" else (node.text?.toString() ?: "")
        var st = node.textSelectionStart
        var en = node.textSelectionEnd
        if (st < 0 || en < 0 || st > cur.length || en > cur.length) { st = cur.length; en = cur.length }
        if (st > en) { val t = st; st = en; en = t }
        return TextState(cur, st, en)
    }

    private fun setText(node: AccessibilityNodeInfo, text: String, cursor: Int): Boolean {
        val ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        })
        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, cursor)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cursor)
        })
        return ok
    }

    fun typeText(s: String): Boolean {
        if (s.isEmpty()) return true
        val node = focusedInput() ?: return false
        val st = current(node)
        return setText(node, st.text.substring(0, st.start) + s + st.text.substring(st.end), st.start + s.length)
    }

    private fun backspace(): Boolean {
        val node = focusedInput() ?: return false
        val st = current(node)
        if (st.start != st.end) return setText(node, st.text.substring(0, st.start) + st.text.substring(st.end), st.start)
        if (st.start == 0) return true
        var from = st.start - 1
        if (from > 0 && Character.isLowSurrogate(st.text[from]) && Character.isHighSurrogate(st.text[from - 1])) from--
        return setText(node, st.text.substring(0, from) + st.text.substring(st.start), from)
    }

    private fun enter(): Boolean {
        val node = focusedInput() ?: return false
        if (Build.VERSION.SDK_INT >= 30) {
            val imeEnter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER
            if (!node.isMultiLine && node.actionList.any { it.id == imeEnter.id }) return node.performAction(imeEnter.id)
        }
        return typeText("\n")
    }
}
