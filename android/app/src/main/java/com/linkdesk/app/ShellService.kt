package com.linkdesk.app

import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.input.InputManager
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import java.lang.reflect.Method

/**
 * Pro mode helper. Shizuku starts this in its own process with shell ("developer") rights,
 * the same rights scrcpy uses. That lets LinkDesk:
 *  - mirror the screen without Android's "share your screen?" prompt (and through screen locks)
 *  - inject real touches, mouse-wheel scrolling and key presses
 * Nothing here runs unless the user installed Shizuku and allowed LinkDesk in it.
 */
class ShellService() : IShellService.Stub() {

    private var virtualDisplay: Any? = null
    private var scToken: IBinder? = null
    private val injector: Any?
    private val injectMethod: Method?
    private var downTime = 0L

    init {
        var inst: Any? = null
        var m: Method? = null
        try {
            inst = try {
                Class.forName("android.hardware.input.InputManagerGlobal").getMethod("getInstance").invoke(null)
            } catch (t: Throwable) {
                InputManager::class.java.getMethod("getInstance").invoke(null)
            }
            m = inst!!.javaClass.getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType)
        } catch (t: Throwable) {
            Log.e(TAG, "shell: input init failed", t)
        }
        injector = inst
        injectMethod = m
    }

    override fun destroy() {
        try { panel(true) } catch (_: Throwable) {}
        stopMirror()
        System.exit(0)
    }

    override fun uid(): Int = android.os.Process.myUid()

    // ------------------------------------------------------------------ screen

    override fun startMirror(surface: Surface, width: Int, height: Int): Boolean {
        stopMirror()
        // Android 14+ (and many earlier builds): mirror display 0 into our surface.
        try {
            val m = DisplayManager::class.java.getMethod(
                "createVirtualDisplay", String::class.java, Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType, Int::class.javaPrimitiveType, Surface::class.java
            )
            virtualDisplay = m.invoke(null, "LinkDesk", width, height, 0, surface)
            if (virtualDisplay != null) return true
        } catch (t: Throwable) {
            Log.w(TAG, "shell: DisplayManager mirror unavailable, trying SurfaceControl", t)
        }
        // Older Android: classic SurfaceControl display.
        return try {
            surfaceControlMirror(surface, width, height)
            true
        } catch (t: Throwable) {
            Log.e(TAG, "shell: mirror failed", t)
            false
        }
    }

    private fun realSize(): Pair<Int, Int> {
        val dmg = Class.forName("android.hardware.display.DisplayManagerGlobal").getMethod("getInstance").invoke(null)
        val info = dmg.javaClass.getMethod("getDisplayInfo", Int::class.javaPrimitiveType).invoke(dmg, 0)
        val w = info.javaClass.getField("logicalWidth").getInt(info)
        val h = info.javaClass.getField("logicalHeight").getInt(info)
        return w to h
    }

    private fun surfaceControlMirror(surface: Surface, w: Int, h: Int) {
        val sc = Class.forName("android.view.SurfaceControl")
        val token = sc.getMethod("createDisplay", String::class.java, Boolean::class.javaPrimitiveType)
            .invoke(null, "LinkDesk", false) as IBinder
        val (rw, rh) = realSize()
        sc.getMethod("openTransaction").invoke(null)
        try {
            sc.getMethod("setDisplaySurface", IBinder::class.java, Surface::class.java).invoke(null, token, surface)
            sc.getMethod("setDisplayProjection", IBinder::class.java, Int::class.javaPrimitiveType, Rect::class.java, Rect::class.java)
                .invoke(null, token, 0, Rect(0, 0, rw, rh), Rect(0, 0, w, h))
            sc.getMethod("setDisplayLayerStack", IBinder::class.java, Int::class.javaPrimitiveType).invoke(null, token, 0)
        } finally {
            sc.getMethod("closeTransaction").invoke(null)
        }
        scToken = token
    }

    override fun stopMirror() {
        virtualDisplay?.let { try { it.javaClass.getMethod("release").invoke(it) } catch (_: Throwable) {} }
        virtualDisplay = null
        scToken?.let {
            try { Class.forName("android.view.SurfaceControl").getMethod("destroyDisplay", IBinder::class.java).invoke(null, it) } catch (_: Throwable) {}
        }
        scToken = null
    }

    // ------------------------------------------------------------------ input

    private fun inject(e: InputEvent): Boolean =
        try { injectMethod?.invoke(injector, e, 0) as? Boolean ?: false } catch (t: Throwable) { false }

    override fun touch(action: Int, x: Float, y: Float): Boolean {
        val now = SystemClock.uptimeMillis()
        if (action == MotionEvent.ACTION_DOWN) downTime = now
        val props = arrayOf(MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER })
        val coords = arrayOf(MotionEvent.PointerCoords().apply {
            this.x = x; this.y = y
            pressure = if (action == MotionEvent.ACTION_UP) 0f else 1f
            size = 1f
        })
        val ev = MotionEvent.obtain(downTime, now, action, 1, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        val ok = inject(ev)
        ev.recycle()
        return ok
    }

    override fun scroll(x: Float, y: Float, h: Float, v: Float): Boolean {
        val now = SystemClock.uptimeMillis()
        val props = arrayOf(MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_MOUSE })
        val coords = arrayOf(MotionEvent.PointerCoords().apply {
            this.x = x; this.y = y
            setAxisValue(MotionEvent.AXIS_HSCROLL, h)
            setAxisValue(MotionEvent.AXIS_VSCROLL, v)
        })
        val ev = MotionEvent.obtain(now, now, MotionEvent.ACTION_SCROLL, 1, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0)
        val ok = inject(ev)
        ev.recycle()
        return ok
    }

    override fun key(keyCode: Int): Boolean {
        val now = SystemClock.uptimeMillis()
        val down = KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD)
        val up = KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD)
        return inject(down) && inject(up)
    }

    /** Types plain keyboard characters. Returns false for characters a keyboard can't produce (emoji, Hindi…). */
    override fun text(s: String): Boolean {
        val kcm = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
        val events = kcm.getEvents(s.toCharArray()) ?: return false
        for (e in events) if (!inject(e)) return false
        return true
    }

    // ------------------------------------------------------------------ phone's own screen

    /**
     * Turns the phone's own panel off (on = false) while the mirror keeps working, like
     * scrcpy's "turn screen off". Pressing the phone's power button turns it back on.
     */
    override fun panel(on: Boolean): Boolean {
        val mode = if (on) 2 else 0 // SurfaceControl.POWER_MODE_NORMAL / POWER_MODE_OFF
        return try {
            val sc = Class.forName("android.view.SurfaceControl")
            val set = sc.getMethod("setDisplayPowerMode", IBinder::class.java, Int::class.javaPrimitiveType)
            val tokens = displayTokens()
            tokens.forEach { set.invoke(null, it, mode) }
            tokens.isNotEmpty()
        } catch (t: Throwable) {
            Log.w(TAG, "shell: panel power failed", t)
            false
        }
    }

    private var displayControl: Class<*>? = null

    private fun displayTokens(): List<IBinder> {
        val sc = Class.forName("android.view.SurfaceControl")
        if (android.os.Build.VERSION.SDK_INT >= 34) {
            try {
                val dc = loadDisplayControl()
                val ids = dc.getMethod("getPhysicalDisplayIds").invoke(null) as LongArray
                val get = dc.getMethod("getPhysicalDisplayToken", Long::class.javaPrimitiveType)
                return ids.toList().mapNotNull { get.invoke(null, it) as? IBinder }
            } catch (t: Throwable) { Log.w(TAG, "shell: DisplayControl", t) }
        }
        try {
            val ids = sc.getMethod("getPhysicalDisplayIds").invoke(null) as LongArray
            val get = sc.getMethod("getPhysicalDisplayToken", Long::class.javaPrimitiveType)
            return ids.toList().mapNotNull { get.invoke(null, it) as? IBinder }
        } catch (_: Throwable) {}
        try { return listOfNotNull(sc.getMethod("getInternalDisplayToken").invoke(null) as? IBinder) } catch (_: Throwable) {}
        return try { listOfNotNull(sc.getMethod("getBuiltInDisplay", Int::class.javaPrimitiveType).invoke(null, 0) as? IBinder) } catch (_: Throwable) { emptyList() }
    }

    /** Android 14+ keeps the display token API in services.jar (same approach as scrcpy). */
    private fun loadDisplayControl(): Class<*> {
        displayControl?.let { return it }
        val clf = Class.forName("com.android.internal.os.ClassLoaderFactory")
        val create = clf.getDeclaredMethod(
            "createClassLoader", ClassLoader::class.java, String::class.java, String::class.java,
            ClassLoader::class.java, Int::class.javaPrimitiveType, Boolean::class.javaPrimitiveType, String::class.java
        )
        val loader = create.invoke(null, "/system/framework/services.jar", null, null, ClassLoader.getSystemClassLoader(), 0, true, null) as ClassLoader
        val dc = loader.loadClass("com.android.server.display.DisplayControl")
        val load = Runtime::class.java.getDeclaredMethod("loadLibrary0", Class::class.java, String::class.java)
        load.isAccessible = true
        load.invoke(Runtime.getRuntime(), dc, "android_servers")
        displayControl = dc
        return dc
    }

    override fun exec(cmd: String): String = try {
        val p = Runtime.getRuntime().exec(arrayOf("sh", "-c", cmd))
        val out = p.inputStream.bufferedReader().readText()
        p.waitFor()
        out
    } catch (t: Throwable) { "error: ${t.message}" }
}
