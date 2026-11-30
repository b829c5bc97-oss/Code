package com.linkdesk.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min

/**
 * Shares this phone's screen with an authorised LinkDesk controller and forwards its
 * taps/typing to [ControlService]. Runs as a foreground service while sharing is on.
 */
class HostService : Service(), Signaling.Listener {

    companion object {
        const val EXTRA_DATA = "data"
        const val ACTION_STOP = "com.linkdesk.app.STOP"
        private const val CHANNEL = "linkdesk_host"
        private const val CHANNEL_FILES = "linkdesk_files"
        private const val NOTIF_ID = 7
        private const val MAX_SIDE = 1280

        @Volatile var running = false
            private set
        @Volatile var status = "Off"
            private set
        @Volatile var connectedTo: String? = null
            private set
        /** Called on the main thread whenever [status] changes (used by MainActivity). */
        var onStatus: (() -> Unit)? = null
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var source: VideoSource? = null
    private var track: VideoTrack? = null
    private var texHelper: SurfaceTextureHelper? = null
    private var sig: Signaling? = null
    private var session: Session? = null
    private val challenges = HashMap<String, Pair<String, Long>>()
    private val fails = ArrayDeque<Long>()
    private var wake: PowerManager.WakeLock? = null
    private var displayListener: DisplayManager.DisplayListener? = null
    private var screenW = 0
    private var screenH = 0
    private var lastWarn = 0L

    private inner class Session(val peer: String, val name: String) {
        var pc: PeerConnection? = null
        var ctl: DataChannel? = null
        var file: DataChannel? = null
        var remoteSet = false
        val pendingIce = ArrayList<IceCandidate>()
        var connected = false
        // file receive state — only touched on the io thread
        var fOut: OutputStream? = null
        var fUri: Uri? = null
        var fFile: File? = null
        var fName = ""
        var fId = ""
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        startInForeground()
        if (track != null) return START_NOT_STICKY // already sharing
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION") intent?.getParcelableExtra(EXTRA_DATA)
        }
        if (data == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            startCapture(data)
        } catch (t: Throwable) {
            Log.e(TAG, "capture failed", t)
            setStatus("Could not start screen sharing")
            stopSelf()
            return START_NOT_STICKY
        }
        running = true
        setStatus("Connecting to LinkDesk server…")
        sig = Signaling(Config.PREFIX + Prefs.deviceId(this), Prefs.token(this), this).also { it.connect() }
        return START_NOT_STICKY
    }

    // ---------------------------------------------------------------- notification

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Screen sharing", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, HostService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
        )
        val title = if (connectedTo != null) "Being controlled by $connectedTo" else "LinkDesk is sharing this phone"
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(title)
            .setContentText("ID ${fmtId(Prefs.deviceId(this))} · $status")
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "Stop sharing", stop).build())
            .build()
    }

    private fun startInForeground() {
        val n = buildNotification()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(NOTIF_ID, n)
    }

    private fun setStatus(s: String) {
        status = s
        if (running) {
            try { getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification()) } catch (_: Exception) {}
        }
        onStatus?.invoke()
    }

    private fun notifyFile(name: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL_FILES, "Received files", NotificationManager.IMPORTANCE_DEFAULT))
        val pi = PendingIntent.getActivity(
            this, 2, Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE
        )
        val n = Notification.Builder(this, CHANNEL_FILES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("File received")
            .setContentText("$name — saved in Downloads/LinkDesk")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build()
        try { nm.notify((System.currentTimeMillis() % 100000).toInt() + 100, n) } catch (_: Exception) {}
    }

    // ---------------------------------------------------------------- capture

    private fun startCapture(data: Intent) {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions()
        )
        val egl = EglBase.create()
        eglBase = egl
        val f = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
        factory = f
        val cap = ScreenCapturerAndroid(data, object : MediaProjection.Callback() {
            override fun onStop() {
                main.post { setStatus("Sharing stopped"); stopSelf() }
            }
        })
        val helper = SurfaceTextureHelper.create("LinkDeskCapture", egl.eglBaseContext)
        val src = f.createVideoSource(true)
        cap.initialize(helper, applicationContext, src.capturerObserver)
        readScreenSize()
        // A square canvas fits the screen in both portrait and landscape, so rotating the
        // phone never needs a new capture (Android 14+ allows only one per permission).
        val side = align16(min(MAX_SIDE, max(screenW, screenH)))
        cap.startCapture(side, side, 30)
        capturer = cap
        texHelper = helper
        source = src
        track = f.createVideoTrack("screen0", src)
        watchRotation()
    }

    private fun align16(v: Int) = max(16, (v / 16) * 16)

    @Suppress("DEPRECATION")
    private fun readScreenSize() {
        val dm = DisplayMetrics()
        getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(dm)
        screenW = dm.widthPixels
        screenH = dm.heightPixels
    }

    private fun watchRotation() {
        val l = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId != Display.DEFAULT_DISPLAY) return
                val ow = screenW; val oh = screenH
                readScreenSize()
                if (ow != screenW || oh != screenH) sendInfo()
            }
        }
        getSystemService(DisplayManager::class.java).registerDisplayListener(l, main)
        displayListener = l
    }

    // ---------------------------------------------------------------- signalling

    override fun onSignalOpen() {
        val s = session
        setStatus(if (s?.connected == true) "Connected" else "Ready — waiting for a connection")
    }

    override fun onSignalDown(reason: String) {
        if (session?.connected != true) setStatus("Reconnecting to LinkDesk server…")
    }

    override fun onSignal(type: String, src: String, payload: JSONObject) {
        val s = session?.takeIf { it.peer == src }
        when (type) {
            "OFFER" -> when (payload.optString("k")) {
                "hello" -> onHello(src)
                "auth" -> onAuth(src, payload)
                "sdp" -> s?.let { onAnswer(it, payload) }
                "ice" -> s?.let { onIce(it, payload.optJSONObject("c")) }
                "bye" -> s?.let { endSession(it, false) }
            }
            "LEAVE", "EXPIRE" -> s?.let { endSession(it, false) }
        }
    }

    private fun reply(dst: String, payload: JSONObject) { sig?.send("ANSWER", dst, payload) }

    private fun locked(): Boolean {
        val now = System.currentTimeMillis()
        while (fails.isNotEmpty() && now - fails.first() > 10 * 60_000) fails.removeFirst()
        return fails.size >= 10
    }

    private fun onHello(src: String) {
        if (locked()) { reply(src, JSONObject().put("k", "denied").put("why", "locked")); return }
        if (challenges.size > 50) challenges.clear()
        val nonce = randomHex(16)
        challenges[src] = nonce to System.currentTimeMillis()
        reply(src, JSONObject().put("k", "challenge").put("nonce", nonce).put("os", "android").put("name", deviceName(this)))
    }

    private fun onAuth(src: String, p: JSONObject) {
        val ch = challenges.remove(src)
        if (ch == null || System.currentTimeMillis() - ch.second > 60_000) {
            reply(src, JSONObject().put("k", "denied").put("why", "expired")); return
        }
        if (locked()) { reply(src, JSONObject().put("k", "denied").put("why", "locked")); return }
        val expect = sha256Hex(ch.first + ":" + Prefs.pin(this))
        if (!MessageDigest.isEqual(expect.toByteArray(), p.optString("proof").toByteArray())) {
            fails.addLast(System.currentTimeMillis())
            reply(src, JSONObject().put("k", "denied").put("why", "pin"))
            return
        }
        startSession(src, p.optString("name").ifBlank { "a computer" })
    }

    // ---------------------------------------------------------------- WebRTC session

    private fun startSession(peer: String, name: String) {
        session?.let { endSession(it, true) }
        val f = factory ?: return
        val t = track ?: return
        val s = Session(peer, name)
        session = s
        acquireWake()
        setStatus("Connecting to $name…")

        val cfg = PeerConnection.RTCConfiguration(Prefs.iceServers(this)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val pc = f.createPeerConnection(cfg, PcObserver(s)) ?: run { endSession(s, true); return }
        s.pc = pc
        pc.addTrack(t, listOf("screen"))

        val ctl = pc.createDataChannel("ctl", DataChannel.Init().apply { ordered = true })
        s.ctl = ctl
        ctl.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                if (ctl.state() == DataChannel.State.OPEN) main.post {
                    if (session !== s) return@post
                    sendInfo()
                    if (ControlService.instance == null) warn("Control is off on the phone. Open LinkDesk on the phone and turn on 'Allow control'.", force = true)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.binary) return
                val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                val msg = try { JSONObject(String(bytes, Charsets.UTF_8)) } catch (_: Exception) { return }
                main.post { if (session === s) handleControl(msg) }
            }
        })

        val fileCh = pc.createDataChannel("file", DataChannel.Init().apply { ordered = true })
        s.file = fileCh
        fileCh.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {}
            override fun onMessage(buffer: DataChannel.Buffer) {
                val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                if (!buffer.binary) {
                    val m = try { JSONObject(String(bytes, Charsets.UTF_8)) } catch (_: Exception) { return }
                    when (m.optString("t")) {
                        "fs" -> {
                            val id = m.optString("id"); val nm = m.optString("name"); val mime = m.optString("mime")
                            io.execute { openFile(s, id, nm, mime) }
                        }
                        "fe" -> io.execute { closeFile(s, true) }
                    }
                } else {
                    io.execute {
                        val out = s.fOut ?: return@execute
                        try { out.write(bytes) } catch (e: IOException) { closeFile(s, false) }
                    }
                }
            }
        })

        pc.createOffer(object : SdpAdapter() {
            override fun onCreateSuccess(sdp: SessionDescription) {
                pc.setLocalDescription(object : SdpAdapter() {
                    override fun onSetSuccess() { main.post { limitBitrate(pc) } }
                }, sdp)
                main.post {
                    if (session !== s) return@post
                    reply(peer, JSONObject()
                        .put("k", "sdp")
                        .put("sdp", JSONObject().put("type", "offer").put("sdp", sdp.description))
                        .put("ice", Prefs.iceJson(this@HostService))
                        .put("os", "android")
                        .put("name", deviceName(this@HostService))
                        .put("w", screenW).put("h", screenH))
                }
            }
        }, MediaConstraints())

        // Give up if the controller never finishes connecting.
        main.postDelayed({ if (session === s && !s.connected) endSession(s, true) }, 45_000)
    }

    private fun limitBitrate(pc: PeerConnection) {
        try {
            pc.senders.firstOrNull { it.track()?.kind() == "video" }?.let { sender ->
                val p = sender.parameters
                p.encodings.forEach { it.maxBitrateBps = 3_000_000; it.maxFramerate = 30 }
                sender.setParameters(p)
            }
        } catch (t: Throwable) { Log.w(TAG, "bitrate", t) }
    }

    private fun onAnswer(s: Session, p: JSONObject) {
        val sdp = p.optJSONObject("sdp")?.optString("sdp") ?: return
        s.pc?.setRemoteDescription(object : SdpAdapter() {
            override fun onSetSuccess() {
                main.post {
                    if (session !== s) return@post
                    s.remoteSet = true
                    s.pendingIce.forEach { s.pc?.addIceCandidate(it) }
                    s.pendingIce.clear()
                }
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    private fun onIce(s: Session, c: JSONObject?) {
        c ?: return
        val cand = c.optString("candidate")
        if (cand.isEmpty()) return
        val mid = if (c.isNull("sdpMid")) "0" else c.optString("sdpMid", "0")
        val ice = IceCandidate(mid, c.optInt("sdpMLineIndex", 0), cand)
        if (s.remoteSet) s.pc?.addIceCandidate(ice) else s.pendingIce.add(ice)
    }

    private inner class PcObserver(val s: Session) : PeerConnection.Observer {
        override fun onIceCandidate(c: IceCandidate) {
            main.post {
                if (session !== s) return@post
                reply(s.peer, JSONObject().put("k", "ice").put("c", JSONObject()
                    .put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex)))
            }
        }
        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            main.post {
                if (session !== s) return@post
                when (newState) {
                    PeerConnection.PeerConnectionState.CONNECTED -> {
                        s.connected = true
                        connectedTo = s.name
                        setStatus("Connected")
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED -> {
                        setStatus("Connection unstable…")
                        main.postDelayed({
                            if (session === s && s.pc?.connectionState() == PeerConnection.PeerConnectionState.DISCONNECTED) endSession(s, true)
                        }, 20_000)
                    }
                    PeerConnection.PeerConnectionState.FAILED,
                    PeerConnection.PeerConnectionState.CLOSED -> endSession(s, false)
                    else -> {}
                }
            }
        }
        override fun onSignalingChange(state: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
        override fun onAddStream(stream: MediaStream) {}
        override fun onRemoveStream(stream: MediaStream) {}
        override fun onDataChannel(dc: DataChannel) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {}
    }

    private fun endSession(s: Session, notifyPeer: Boolean) {
        if (session !== s) return
        session = null
        connectedTo = null
        if (notifyPeer) reply(s.peer, JSONObject().put("k", "bye"))
        val pc = s.pc
        s.pc = null
        listOf(s.ctl, s.file).forEach { dc ->
            try { dc?.unregisterObserver(); dc?.close(); dc?.dispose() } catch (_: Throwable) {}
        }
        s.ctl = null
        s.file = null
        io.execute { closeFile(s, false) }
        try { pc?.dispose() } catch (_: Throwable) {}
        releaseWake()
        if (running) setStatus(if (sig?.isOpen == true) "Ready — waiting for a connection" else "Reconnecting to LinkDesk server…")
    }

    // ---------------------------------------------------------------- control messages

    private fun sendCtl(json: JSONObject) {
        val dc = session?.ctl ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(json.toString().toByteArray(Charsets.UTF_8)), false))
    }

    private fun sendInfo() {
        val bat = try { getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) } catch (_: Exception) { -1 }
        val j = JSONObject().put("t", "info").put("os", "android").put("name", deviceName(this)).put("w", screenW).put("h", screenH)
        if (bat in 0..100) j.put("bat", bat)
        sendCtl(j)
    }

    private fun warn(text: String, force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastWarn < 5000) return
        lastWarn = now
        sendCtl(JSONObject().put("t", "warn").put("s", text))
    }

    private fun handleControl(m: JSONObject) {
        when (m.optString("t")) {
            "clip" -> setClipboard(m.optString("s"))
            "paste" -> {
                val text = m.optString("s")
                val svc = ControlService.instance
                if (svc == null || !svc.typeText(text)) {
                    setClipboard(text)
                    warn("No text box is selected on the phone, so the text was copied to its clipboard instead.", force = true)
                }
            }
            else -> {
                val svc = ControlService.instance
                if (svc == null) {
                    warn("Control is off on the phone. Open LinkDesk on the phone and turn on 'Allow control'.")
                    return
                }
                if (!svc.handle(m)) {
                    when (m.optString("t")) {
                        "text", "bksp", "enter" -> warn("Tap a text box on the phone first.")
                    }
                }
            }
        }
    }

    private fun setClipboard(s: String) {
        try {
            (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("LinkDesk", s))
        } catch (t: Throwable) { Log.w(TAG, "clipboard", t) }
    }

    // ---------------------------------------------------------------- files (io thread)

    private fun openFile(s: Session, id: String, rawName: String, mime: String) {
        closeFile(s, false)
        val name = rawName.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").take(150).ifBlank { "file" }
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LinkDesk")
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException("insert failed")
                s.fUri = uri
                s.fOut = contentResolver.openOutputStream(uri) ?: throw IOException("open failed")
            } else {
                val dir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "LinkDesk").apply { mkdirs() }
                var f = File(dir, name)
                var i = 1
                val base = name.substringBeforeLast('.')
                val ext = name.substringAfterLast('.', "")
                while (f.exists()) { f = File(dir, if (ext.isEmpty()) "$base ($i)" else "$base ($i).$ext"); i++ }
                s.fFile = f
                s.fOut = FileOutputStream(f)
            }
            s.fName = name
            s.fId = id
        } catch (e: Exception) {
            Log.w(TAG, "open file", e)
            s.fOut = null
            fileReply(s, id, false, null)
        }
    }

    private fun closeFile(s: Session, ok: Boolean) {
        val out = s.fOut ?: return
        s.fOut = null
        var success = ok
        try { out.close() } catch (_: Exception) { success = false }
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                s.fUri?.let { uri ->
                    if (success) contentResolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                    else contentResolver.delete(uri, null, null)
                }
            } else if (!success) s.fFile?.delete()
        } catch (t: Throwable) { Log.w(TAG, "finish file", t) }
        val where = if (Build.VERSION.SDK_INT >= 29) "Downloads/LinkDesk" else "Android/data/$packageName/files/Download/LinkDesk"
        if (s.fId.isNotEmpty()) fileReply(s, s.fId, success, if (success) where else null)
        if (success) { val n = s.fName; main.post { notifyFile(n) } }
        s.fUri = null; s.fFile = null; s.fId = ""; s.fName = ""
    }

    private fun fileReply(s: Session, id: String, ok: Boolean, where: String?) {
        val dc = s.file ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        val j = JSONObject().put("t", "fd").put("id", id).put("ok", ok)
        if (where != null) j.put("where", where)
        try { dc.send(DataChannel.Buffer(ByteBuffer.wrap(j.toString().toByteArray()), false)) } catch (_: Throwable) {}
    }

    // ---------------------------------------------------------------- wake lock

    @Suppress("DEPRECATION")
    private fun acquireWake() {
        if (wake?.isHeld == true) return
        val pm = getSystemService(PowerManager::class.java)
        wake = pm.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "LinkDesk:session").apply {
            setReferenceCounted(false)
            acquire(4 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWake() {
        try { if (wake?.isHeld == true) wake?.release() } catch (_: Throwable) {}
        wake = null
    }

    // ---------------------------------------------------------------- teardown

    override fun onDestroy() {
        session?.let { endSession(it, true) }
        running = false
        connectedTo = null
        sig?.close(); sig = null
        displayListener?.let { getSystemService(DisplayManager::class.java).unregisterDisplayListener(it) }
        try { capturer?.stopCapture() } catch (_: Throwable) {}
        try { capturer?.dispose() } catch (_: Throwable) {}
        capturer = null
        try { track?.dispose() } catch (_: Throwable) {}
        track = null
        try { source?.dispose() } catch (_: Throwable) {}
        source = null
        try { texHelper?.dispose() } catch (_: Throwable) {}
        texHelper = null
        try { factory?.dispose() } catch (_: Throwable) {}
        factory = null
        try { eglBase?.release() } catch (_: Throwable) {}
        eglBase = null
        releaseWake()
        io.shutdown()
        status = "Off"
        onStatus?.invoke()
        super.onDestroy()
    }
}
