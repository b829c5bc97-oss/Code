package com.linkdesk.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.util.Log
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink

/** Shared plumbing: frames drawn into our Surface go straight to WebRTC. */
abstract class SurfaceCapturer : VideoCapturer, VideoSink {
    protected var helper: SurfaceTextureHelper? = null
    protected var observer: CapturerObserver? = null
    protected var context: Context? = null
    protected var surface: Surface? = null
    protected var width = 0
    protected var height = 0

    override fun initialize(h: SurfaceTextureHelper, ctx: Context, obs: CapturerObserver) {
        helper = h; context = ctx; observer = obs
    }

    protected fun openSurface(w: Int, h: Int): Surface {
        width = w; height = h
        val th = helper!!
        th.setTextureSize(w, h)
        val s = Surface(th.surfaceTexture)
        surface = s
        observer?.onCapturerStarted(true)
        th.startListening(this)
        return s
    }

    protected fun closeSurface() {
        try { helper?.stopListening() } catch (_: Throwable) {}
        try { surface?.release() } catch (_: Throwable) {}
        surface = null
        try { observer?.onCapturerStopped() } catch (_: Throwable) {}
    }

    override fun onFrame(frame: VideoFrame) { observer?.onFrameCaptured(frame) }
    override fun isScreencast() = true
    override fun dispose() {}
}

/** Pro mode: the Shizuku helper mirrors the display into our Surface. No prompt, survives locks. */
class ShellScreenCapturer(private val shell: IShellService) : SurfaceCapturer() {
    var ok = false
        private set

    override fun startCapture(w: Int, h: Int, fps: Int) {
        val s = openSurface(w, h)
        ok = try { shell.startMirror(s, w, h) } catch (t: Throwable) { Log.w(TAG, "shell mirror", t); false }
    }

    override fun changeCaptureFormat(w: Int, h: Int, fps: Int) {
        width = w; height = h
        helper?.setTextureSize(w, h)
        val s = surface ?: return
        try { shell.startMirror(s, w, h) } catch (t: Throwable) { Log.w(TAG, "shell resize", t) }
    }

    override fun stopCapture() {
        try { shell.stopMirror() } catch (_: Throwable) {}
        closeSurface()
    }
}

/** Normal mode: Android's screen-share permission. The display is resized (not recreated) on rotation. */
class ProjectionCapturer(private val data: Intent, private val onStopped: () -> Unit) : SurfaceCapturer() {
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null

    override fun startCapture(w: Int, h: Int, fps: Int) {
        val ctx = context ?: return
        val mpm = ctx.getSystemService(MediaProjectionManager::class.java)
        val p = mpm.getMediaProjection(Activity.RESULT_OK, data) ?: throw IllegalStateException("no projection")
        projection = p
        p.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { onStopped() }
        }, helper?.handler)
        val s = openSurface(w, h)
        display = p.createVirtualDisplay("LinkDesk", w, h, 400, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, s, null, null)
    }

    override fun changeCaptureFormat(w: Int, h: Int, fps: Int) {
        width = w; height = h
        helper?.setTextureSize(w, h)
        try { display?.resize(w, h, 400) } catch (t: Throwable) { Log.w(TAG, "projection resize", t) }
    }

    override fun stopCapture() {
        try { display?.release() } catch (_: Throwable) {}
        display = null
        closeSurface()
        try { projection?.stop() } catch (_: Throwable) {}
        projection = null
    }
}
