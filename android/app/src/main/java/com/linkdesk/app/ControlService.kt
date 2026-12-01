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

    private val handler = android.os.Handler(android.os.Looper.getMainLooper())
    @Volatile private var autoAcceptUntil = 0L
    @Volatile private var waSendUntil = 0L

    override fun onServiceConnected() { instance = this }
    override fun onUnbind(intent: Intent?): Boolean { instance = null; return super.onUnbind(intent) }
    override fun onDestroy() { instance = null; super.onDestroy() }
    override fun onInterrupt() {}

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val now = System.currentTimeMillis()
        if (now < autoAcceptUntil) tryAutoAccept()
        if (now < waSendUntil) tryWhatsAppSend()
    }

    /** For ~20 s, press "Start" on Android's screen-share prompt (only used for a paired Mac). */
    fun armAutoAccept() {
        autoAcceptUntil = System.currentTimeMillis() + 20_000
        poll { System.currentTimeMillis() < autoAcceptUntil && tryAutoAccept().not() }
    }

    /** For ~15 s, press WhatsApp's Send button once the chat opens. */
    fun armWhatsAppSend() {
        waSendUntil = System.currentTimeMillis() + 15_000
        poll { System.currentTimeMillis() < waSendUntil && tryWhatsAppSend().not() }
    }

    private fun poll(again: () -> Boolean) {
        val r = object : Runnable { override fun run() { if (again()) handler.postDelayed(this, 300) } }
        handler.postDelayed(r, 300)
    }

    private val acceptIds = listOf("android:id/button1", "com.android.systemui:id/button1", "com.android.systemui:id/accept")
    private val acceptLabels = setOf("start now", "start", "share screen", "start sharing", "share", "allow", "begin now")

    private fun allRoots(): List<AccessibilityNodeInfo> {
        val roots = ArrayList<AccessibilityNodeInfo>()
        try { windows?.forEach { w -> w.root?.let { roots.add(it) } } } catch (_: Throwable) {}
        rootInActiveWindow?.let { roots.add(it) }
        return roots
    }

    private fun tryAutoAccept(): Boolean {
        for (root in allRoots()) {
            val pkg = root.packageName?.toString() ?: ""
            if (pkg != "android" && !pkg.contains("systemui") && !pkg.contains("permissioncontroller")) continue
            for (id in acceptIds) {
                root.findAccessibilityNodeInfosByViewId(id)?.firstOrNull { it.isEnabled }?.let { node ->
                    if (clickable(node)) { autoAcceptUntil = 0; return true }
                }
            }
            for (label in acceptLabels) {
                root.findAccessibilityNodeInfosByText(label)?.firstOrNull { (it.text?.toString() ?: "").trim().lowercase() == label }?.let { node ->
                    if (clickable(node)) { autoAcceptUntil = 0; return true }
                }
            }
        }
        return false
    }

    private fun tryWhatsAppSend(): Boolean {
        for (root in allRoots()) {
            val pkg = root.packageName?.toString() ?: ""
            if (!pkg.startsWith("com.whatsapp")) continue
            val node = root.findAccessibilityNodeInfosByViewId("$pkg:id/send")?.firstOrNull()
                ?: root.findAccessibilityNodeInfosByText("Send")?.firstOrNull { it.contentDescription?.toString().equals("Send", true) }
            if (node != null && clickable(node)) { waSendUntil = 0; return true }
        }
        return false
    }

    /** Clicks the node or its nearest clickable parent. */
    private fun clickable(node: AccessibilityNodeInfo): Boolean {
        var n: AccessibilityNodeInfo? = node
        var depth = 0
        while (n != null && depth < 5) {
            if (n.isClickable) return n.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            n = n.parent
            depth++
        }
        return false
    }

    /** @return false if the action could not be done (e.g. no text box focused). */
    fun handle(m: JSONObject): Boolean = when (m.optString("t")) {
        "tap" -> { press(m.optDouble("x"), m.optDouble("y"), 60); true }
        "long" -> { press(m.optDouble("x"), m.optDouble("y"), m.optLong("d", 700).coerceIn(550, 3000)); true }
        "swipe" -> { swipe(m); true }
        "td" -> { touchDown(m.optDouble("x"), m.optDouble("y")); true }
        "tm" -> { touchMove(m.optDouble("x"), m.optDouble("y")); true }
        "tu" -> { touchUp(m.optDouble("x"), m.optDouble("y")); true }
        "scroll" -> { scrollBy(m.optDouble("x"), m.optDouble("y"), m.optDouble("dy", 0.0)); true }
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

    // ------------------------------------------------------------ live drag (finger follows the mouse)

    private var stroke: GestureDescription.StrokeDescription? = null
    private var lastX = 0f
    private var lastY = 0f
    private val pending = ArrayList<Pair<Float, Float>>()
    private var upPending = false
    private var inFlight = false
    private var lastSeg = 0L

    private fun touchDown(nx: Double, ny: Double) {
        val (w, h) = screen()
        val (x, y) = toPx(nx, ny, w, h)
        pending.clear(); upPending = false
        val p = Path().apply { moveTo(x, y); lineTo(x + 0.5f, y) }
        val s = try { GestureDescription.StrokeDescription(p, 0, 16, true) } catch (t: Throwable) { return }
        stroke = s
        lastX = x + 0.5f; lastY = y
        lastSeg = android.os.SystemClock.uptimeMillis()
        send(s)
    }

    private fun touchMove(nx: Double, ny: Double) {
        if (stroke == null) return
        val (w, h) = screen()
        pending.add(toPx(nx, ny, w, h))
        if (!inFlight) pump()
    }

    private fun touchUp(nx: Double, ny: Double) {
        if (stroke == null) return
        val (w, h) = screen()
        pending.add(toPx(nx, ny, w, h))
        upPending = true
        if (!inFlight) pump()
    }

    private fun pump() {
        val s = stroke ?: return
        if (pending.isEmpty() && !upPending) return
        val path = Path().apply {
            moveTo(lastX, lastY)
            pending.forEach { lineTo(it.first, it.second) }
        }
        val end = pending.lastOrNull() ?: (lastX to lastY)
        if (end.first == lastX && end.second == lastY) path.lineTo(lastX + 0.5f, lastY)
        val now = android.os.SystemClock.uptimeMillis()
        val dur = (now - lastSeg).coerceIn(8, 60)
        val willContinue = !upPending
        val next = try { s.continueStroke(path, 0, dur, willContinue) } catch (t: Throwable) { stroke = null; pending.clear(); return }
        lastX = end.first; lastY = end.second; lastSeg = now
        pending.clear()
        if (!willContinue) upPending = false
        stroke = if (willContinue) next else null
        send(next)
    }

    private fun send(s: GestureDescription.StrokeDescription) {
        inFlight = true
        val ok = try {
            dispatchGesture(GestureDescription.Builder().addStroke(s).build(), object : AccessibilityService.GestureResultCallback() {
                override fun onCompleted(g: GestureDescription?) { inFlight = false; if (stroke != null) pump() }
                override fun onCancelled(g: GestureDescription?) { inFlight = false; stroke = null; pending.clear() }
            }, handler)
        } catch (t: Throwable) { false }
        if (!ok) { inFlight = false; stroke = null }
    }

    /** Mouse wheel without Pro mode: a quick short swipe at the pointer. */
    private fun scrollBy(nx: Double, ny: Double, notches: Double) {
        if (notches == 0.0 || notches.isNaN()) return
        val k = (notches * 0.12).coerceIn(-0.45, 0.45)
        val y2 = (ny - k).coerceIn(0.03, 0.97)
        val (w, h) = screen()
        val (x1, yy1) = toPx(nx, ny, w, h)
        val (_, yy2) = toPx(nx, y2, w, h)
        val p = Path().apply { moveTo(x1, yy1); lineTo(x1, yy2) }
        dispatch(p, 140)
    }

    // ------------------------------------------------------------ lock screen (unlock from the Mac)

    fun lockScreen(): Boolean = Build.VERSION.SDK_INT >= 28 && performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)

    /** Swipes up on the lock screen so the PIN pad appears. */
    fun swipeUp() {
        val (w, h) = screen()
        dispatch(Path().apply { moveTo(w / 2f, h * 0.85f); lineTo(w / 2f, h * 0.30f) }, 260)
    }

    private fun lockRoots(): List<AccessibilityNodeInfo> = allRoots().filter {
        val p = it.packageName?.toString() ?: ""
        p.contains("systemui") || p.contains("keyguard") || p == "android"
    }

    private fun findNode(root: AccessibilityNodeInfo, pred: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        val q = ArrayDeque<AccessibilityNodeInfo>()
        q.add(root)
        var seen = 0
        while (q.isNotEmpty() && seen < 900) {
            val n = q.removeFirst(); seen++
            if (pred(n)) return n
            for (i in 0 until n.childCount) n.getChild(i)?.let { q.add(it) }
        }
        return null
    }

    private fun digitKey(root: AccessibilityNodeInfo, ch: Char): AccessibilityNodeInfo? {
        root.findAccessibilityNodeInfosByViewId("com.android.systemui:id/key$ch")?.firstOrNull()?.let { return it }
        val s = ch.toString()
        return findNode(root) { n ->
            val t = n.text?.toString()?.trim() ?: ""
            val d = n.contentDescription?.toString()?.trim() ?: ""
            val looks = t == s || d == s ||
                (t.length in 2..8 && t[0] == ch && t.drop(1).all { it.isLetter() || it.isWhitespace() }) ||
                (d.length in 2..10 && d.startsWith(s) && d.drop(1).none { it.isDigit() })
            looks && (n.isClickable || n.parent?.isClickable == true)
        }
    }

    private fun confirm(field: AccessibilityNodeInfo?) {
        if (field != null && Build.VERSION.SDK_INT >= 30) {
            val enter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER
            if (field.actionList.any { it.id == enter.id } && field.performAction(enter.id)) return
        }
        val labels = setOf("ok", "enter", "done", "confirm", "next", "unlock")
        for (r in lockRoots()) {
            r.findAccessibilityNodeInfosByViewId("com.android.systemui:id/key_enter")?.firstOrNull()?.let { if (clickable(it)) return }
            val n = findNode(r) { x ->
                val t = (x.text?.toString() ?: "").trim().lowercase()
                val d = (x.contentDescription?.toString() ?: "").trim().lowercase()
                (t in labels || d in labels) && (x.isClickable || x.parent?.isClickable == true)
            }
            if (n != null && clickable(n)) return
        }
        // Nothing to press: Samsung's "confirm PIN without tapping OK" unlocks by itself.
    }

    /**
     * Types [pin] into the phone's PIN or password screen (it must already be showing).
     * @return true if it found a place to type it.
     */
    fun enterPin(pin: String): Boolean {
        if (pin.isEmpty()) return false
        val roots = lockRoots()
        for (r in roots) {
            val field = findNode(r) { it.isEditable && (it.isPassword || it.isFocused) } ?: continue
            field.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            if (field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, pin)
                })) { confirm(field); return true }
        }
        if (!pin.all { it.isDigit() }) return false
        var typed = 0
        for (ch in pin) {
            val key = lockRoots().firstNotNullOfOrNull { digitKey(it, ch) } ?: break
            if (!clickable(key)) break
            typed++
            try { Thread.sleep(70) } catch (_: InterruptedException) {}
        }
        if (typed != pin.length) return false
        try { Thread.sleep(120) } catch (_: InterruptedException) {}
        confirm(null)
        return true
    }

    // ------------------------------------------------------------ typing

    private fun focusedInput(): AccessibilityNodeInfo? {
        val n = findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        return n?.takeIf { it.isEditable }
    }

    private data class TextState(val text: String, val start: Int, val end: Int)

    private fun current(node: AccessibilityNodeInfo): TextState {
        val showingHint = Build.VERSION.SDK_INT >= 26 && node.isShowingHintText
        val hint = if (Build.VERSION.SDK_INT >= 26) node.hintText?.toString() else null
        var cur = node.text?.toString() ?: ""
        // Many apps (WhatsApp included) report their grey placeholder ("Message") as the text
        // of an empty box. Treat that as empty so we don't type after it or fail to delete.
        if (showingHint || (!hint.isNullOrEmpty() && cur == hint)) cur = ""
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
