package com.linkdesk.app

import android.Manifest
import android.app.DownloadManager
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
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
import android.os.UserManager
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.telecom.TelecomManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.KeyEvent
import android.view.MotionEvent
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.VideoCapturer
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
 * The phone side of LinkDesk. Runs as a foreground service:
 *  - "link" mode: stays reachable for paired devices (notifications, calls, files, clipboard)
 *  - screen sharing starts when a controller turns the mirror on (asks Android for permission
 *    automatically, and can press "Start" itself for a paired Mac).
 */
class HostService : Service(), Signaling.Listener {

    companion object {
        const val EXTRA_DATA = "data"
        const val ACTION_STOP = "com.linkdesk.app.STOP"
        const val ACTION_LINK = "com.linkdesk.app.LINK"
        const val ACTION_CAPTURE_DENIED = "com.linkdesk.app.CAPTURE_DENIED"
        private const val CHANNEL = "linkdesk_host"
        private const val CHANNEL_FILES = "linkdesk_files"
        private const val CHANNEL_ASK = "linkdesk_ask"
        private const val NOTIF_ID = 7
        private const val ASK_ID = 8
        private const val MAX_SIDE = 1280

        @Volatile var instance: HostService? = null
            private set
        @Volatile var running = false
            private set
        @Volatile var status = "Off"
            private set
        @Volatile var connectedTo: String? = null
            private set
        @Volatile var screenOn = false
            private set
        /** Called on the main thread whenever the state changes (used by MainActivity). */
        var onStatus: (() -> Unit)? = null

        fun start(ctx: Context) {
            ctx.startForegroundService(Intent(ctx, HostService::class.java).setAction(ACTION_LINK))
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private val sendIo = Executors.newSingleThreadExecutor()
    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var capturer: VideoCapturer? = null
    private var captureKind: String? = null           // "shell" (Pro mode) or "projection"
    private val pairCodes = HashMap<String, Long>()    // one-time QR pairing codes → expiry
    private val shellListener: () -> Unit = { onShellChanged() }
    private var idleStop: Runnable? = null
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
    private var askedAt = 0L
    private var callState = "idle"
    private var telephonyCallback: Any? = null
    private var phoneListener: PhoneStateListener? = null
    // lock screen / unlock from the Mac
    private val unlockIo = Executors.newSingleThreadExecutor()
    private var lockReceiver: BroadcastReceiver? = null
    private var lastLock = ""
    private val unlockFails = ArrayDeque<Long>()
    @Volatile private var unlocking = false
    private var remoteUnlocked = false   // unlocked from the Mac → lock again when the Mac lets go
    private var mirrorWake: PowerManager.WakeLock? = null
    private var panelOff = false         // phone's own screen kept dark while the Mac uses it
    private var shellSetupDone = false
    private val lockPoll = object : Runnable {
        override fun run() {
            if (session?.connected == true) sendLock()
            main.postDelayed(this, 2000)
        }
    }

    private inner class Session(val peer: String, var name: String, val did: String?, var paired: Boolean) {
        var pc: PeerConnection? = null
        var ctl: DataChannel? = null
        var file: DataChannel? = null
        var videoSender: RtpSender? = null
        var mirrorOn = false
        var subNotif = false
        var dataSaver = false
        var remoteSet = false
        val pendingIce = ArrayList<IceCandidate>()
        var connected = false
        // incoming file — io thread only
        var fOut: OutputStream? = null
        var fUri: Uri? = null
        var fFile: File? = null
        var fName = ""
        var fId = ""
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        ShellBridge.init(this)
        ShellBridge.addListener(shellListener)
        ShellBridge.tryBind()
        registerLockWatch()
        main.postDelayed(lockPoll, 2000)
        Keeper.scheduleWatchdog(this)
        Keeper.ensureAccessibility(this)
    }

    /** Pro mode became available (or went away). */
    private fun onShellChanged() {
        val s = session
        val svc = ShellBridge.service
        if (svc != null && !shellSetupDone) {
            shellSetupDone = true
            sendIo.execute {
                val n = try { Keeper.shellSetup(this, svc) } catch (_: Throwable) { 0 }
                Log.i(TAG, "pro mode setup: $n steps ok")
                main.post { sendInfo(); onStatus?.invoke() }
            }
        }
        if (ShellBridge.service != null) {
            if (s != null && s.mirrorOn && (track == null || askedAt > 0) && captureKind != "projection") {
                if (startShellCapture()) { askedAt = 0; attachTrack(s); sendMirror(s, "on") }
            }
        } else if (captureKind == "shell") stopCapture()
        sendInfo()
        onStatus?.invoke()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> { stopSelf(); return START_NOT_STICKY }
            ACTION_CAPTURE_DENIED -> {
                askedAt = 0
                session?.let { if (it.mirrorOn) sendMirror(it, "denied") }
                if (!running) stopSelf()
                return START_STICKY
            }
        }
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION") intent?.getParcelableExtra(EXTRA_DATA)
        }
        startInForeground(projection = data != null || track != null)
        try { initFactory() } catch (t: Throwable) { Log.e(TAG, "webrtc init", t); stopSelf(); return START_NOT_STICKY }

        if (data != null && track == null) {
            try {
                startCaptureWith(ProjectionCapturer(data) { main.post { stopCapture() } }, "projection")
            } catch (t: Throwable) {
                Log.e(TAG, "capture failed", t)
                startInForeground(projection = false)
            }
            askedAt = 0
            getSystemService(NotificationManager::class.java).cancel(ASK_ID)
            session?.let { s -> if (s.mirrorOn && track != null) { attachTrack(s); sendMirror(s, "on") } }
        }
        if (!running) {
            running = true
            setStatus("Connecting to LinkDesk server…")
            sig = Signaling(Config.PREFIX + Prefs.deviceId(this), Prefs.token(this), this).also { it.connect() }
            registerCallWatch()
        }
        onStatus?.invoke()
        return START_STICKY
    }

    // ---------------------------------------------------------------- notification

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "LinkDesk running", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, HostService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
        )
        val who = connectedTo
        val title = when {
            who != null && track != null -> "Showing your screen on $who"
            who != null -> "Connected to $who"
            else -> "LinkDesk is ready"
        }
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(title)
            .setContentText(status)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "Turn off", stop).build())
            .build()
    }

    private fun startInForeground(projection: Boolean) {
        val n = buildNotification()
        if (Build.VERSION.SDK_INT >= 29) {
            var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            if (projection) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            startForeground(NOTIF_ID, n, type)
        } else startForeground(NOTIF_ID, n)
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
            .setContentTitle("File from your Mac")
            .setContentText("$name — saved in Downloads/LinkDesk")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build()
        try { nm.notify((System.currentTimeMillis() % 100000).toInt() + 100, n) } catch (_: Exception) {}
    }

    /** Fallback when Android doesn't let us open the screen-share prompt by ourselves. */
    private fun notifyAsk(who: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL_ASK, "Screen sharing requests", NotificationManager.IMPORTANCE_HIGH))
        val pi = PendingIntent.getActivity(
            this, 3, Intent(this, CaptureRequestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val n = Notification.Builder(this, CHANNEL_ASK)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("$who wants to see your screen")
            .setContentText("Tap to allow")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_CALL)
            .build()
        try { nm.notify(ASK_ID, n) } catch (_: Exception) {}
    }

    // ---------------------------------------------------------------- WebRTC + capture

    private fun initFactory() {
        if (factory != null) return
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions()
        )
        val egl = EglBase.create()
        eglBase = egl
        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
    }

    /** Video size: the phone's own shape, long side up to 1920 px (sharp text), multiples of 8. */
    private fun captureSize(): Pair<Int, Int> {
        if (screenW == 0) readScreenSize()
        val long = max(screenW, screenH).coerceAtLeast(1)
        val scale = min(1.0, 1920.0 / long)
        return align8((screenW * scale).toInt()) to align8((screenH * scale).toInt())
    }

    private fun align8(v: Int) = max(8, (v / 8) * 8)

    private fun startCaptureWith(cap: VideoCapturer, kind: String) {
        val f = factory ?: return
        val egl = eglBase ?: return
        stopCapture()
        val helper = SurfaceTextureHelper.create("LinkDeskCapture", egl.eglBaseContext)
        val src = f.createVideoSource(true)
        cap.initialize(helper, applicationContext, src.capturerObserver)
        readScreenSize()
        val (w, h) = captureSize()
        cap.startCapture(w, h, 60)
        src.adaptOutputFormat(max(w, h), min(w, h), 60)
        capturer = cap
        captureKind = kind
        texHelper = helper
        source = src
        track = f.createVideoTrack("screen0", src)
        screenOn = true
        watchRotation()
        setStatus(if (connectedTo != null) "Connected" else "Ready — your Mac can connect")
    }

    /** Pro mode capture: no prompt. Returns false if the helper couldn't mirror the screen. */
    private fun startShellCapture(): Boolean {
        val svc = ShellBridge.service ?: return false
        try {
            if (!getSystemService(PowerManager::class.java).isInteractive) svc.key(KeyEvent.KEYCODE_WAKEUP)
        } catch (_: Throwable) {}
        val cap = ShellScreenCapturer(svc)
        startCaptureWith(cap, "shell")
        if (!cap.ok) { stopCapture(); return false }
        return true
    }

    /** Screen sharing stopped (by the user, Android or idling) — stay reachable in link mode. */
    private fun stopCapture() {
        val cap = capturer ?: return
        val kind = captureKind
        capturer = null
        captureKind = null
        session?.videoSender?.let { try { it.setTrack(null, false) } catch (_: Throwable) {} }
        displayListener?.let { getSystemService(DisplayManager::class.java).unregisterDisplayListener(it) }
        displayListener = null
        try { cap.stopCapture() } catch (_: Throwable) {}
        try { cap.dispose() } catch (_: Throwable) {}
        try { track?.dispose() } catch (_: Throwable) {}
        track = null
        try { source?.dispose() } catch (_: Throwable) {}
        source = null
        try { texHelper?.dispose() } catch (_: Throwable) {}
        texHelper = null
        screenOn = false
        if (running && kind == "projection") startInForeground(projection = false)
        session?.let { if (it.mirrorOn) sendMirror(it, "off") }
        onStatus?.invoke()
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
        if (displayListener != null) return
        val l = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId != Display.DEFAULT_DISPLAY) return
                val ow = screenW; val oh = screenH
                readScreenSize()
                if (ow != screenW || oh != screenH) {
                    val (w, h) = captureSize()
                    try { capturer?.changeCaptureFormat(w, h, 60) } catch (t: Throwable) { Log.w(TAG, "resize", t) }
                    try { source?.adaptOutputFormat(max(w, h), min(w, h), 60) } catch (_: Throwable) {}
                    sendInfo()
                }
            }
        }
        getSystemService(DisplayManager::class.java).registerDisplayListener(l, main)
        displayListener = l
    }

    /** Opens Android's "share your screen?" prompt; for a paired Mac LinkDesk can press Start itself. */
    private fun requestCapture(s: Session) {
        if (!userUnlocked()) { sendMirror(s, "boot"); return }
        if (ShellBridge.service != null && startShellCapture()) { attachTrack(s); sendMirror(s, "on"); return }
        val now = System.currentTimeMillis()
        if (now - askedAt < 25_000) { sendMirror(s, "asking"); return }
        askedAt = now
        acquireWake()
        if (s.paired && Prefs.autoAccept(this)) ControlService.instance?.armAutoAccept()
        try {
            startActivity(Intent(this, CaptureRequestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (t: Throwable) { Log.w(TAG, "open capture prompt", t) }
        notifyAsk(s.name)
        sendMirror(s, "asking")
    }

    private fun attachTrack(s: Session) {
        val t = track ?: return
        try { s.videoSender?.setTrack(t, false) } catch (e: Throwable) { Log.w(TAG, "attach", e) }
    }

    private fun detachTrack(s: Session) {
        try { s.videoSender?.setTrack(null, false) } catch (e: Throwable) { Log.w(TAG, "detach", e) }
    }

    private fun sendMirror(s: Session, state: String) {
        if (session !== s) return
        sendCtl(JSONObject().put("t", "mirror").put("state", state))
        if (state == "on") sendInfo()
    }

    // ---------------------------------------------------------------- signalling

    override fun onSignalOpen() {
        setStatus(if (session?.connected == true) "Connected" else "Ready — your Mac can connect")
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

    private fun same(a: String, b: String) = MessageDigest.isEqual(a.toByteArray(), b.toByteArray())

    private fun onAuth(src: String, p: JSONObject) {
        val ch = challenges.remove(src)
        if (ch == null || System.currentTimeMillis() - ch.second > 60_000) {
            reply(src, JSONObject().put("k", "denied").put("why", "expired")); return
        }
        if (locked()) { reply(src, JSONObject().put("k", "denied").put("why", "locked")); return }
        val did = p.optString("did").take(64)
        val proof = p.optString("proof")
        if (p.optString("mode") == "key") {
            val entry = Prefs.findPaired(this, did)
            if (entry == null || !same(sha256Hex(ch.first + ":" + entry.key), proof)) {
                if (entry != null) fails.addLast(System.currentTimeMillis())
                reply(src, JSONObject().put("k", "denied").put("why", "unpaired"))
                return
            }
            startSession(src, entry.name, did, paired = true)
            return
        }
        val now = System.currentTimeMillis()
        pairCodes.entries.removeAll { it.value < now }
        val code = pairCodes.keys.firstOrNull { same(sha256Hex(ch.first + ":" + it), proof) }
        if (code != null) pairCodes.remove(code)
        else if (!same(sha256Hex(ch.first + ":" + Prefs.pin(this)), proof)) {
            fails.addLast(System.currentTimeMillis())
            reply(src, JSONObject().put("k", "denied").put("why", "pin"))
            return
        }
        startSession(src, p.optString("name").ifBlank { "a computer" }.take(60), did.ifBlank { null }, paired = false)
    }

    private fun startSession(peer: String, name: String, did: String?, paired: Boolean) {
        session?.let { endSession(it, true) }
        val f = factory ?: return
        val s = Session(peer, name, did, paired)
        session = s
        setStatus("Connecting to $name…")

        val cfg = PeerConnection.RTCConfiguration(Prefs.iceServers(this)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val pc = f.createPeerConnection(cfg, PcObserver(s)) ?: run { endSession(s, true); return }
        s.pc = pc
        // The video sender starts empty; the screen is attached only while the mirror is open.
        val tr = pc.addTransceiver(
            MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
            RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("screen"))
        )
        s.videoSender = tr.sender

        val ctl = pc.createDataChannel("ctl", DataChannel.Init().apply { ordered = true })
        s.ctl = ctl
        ctl.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                if (ctl.state() == DataChannel.State.OPEN) main.post {
                    if (session !== s) return@post
                    sendInfo()
                    sendLock(true)
                    if (ControlService.instance == null && ShellBridge.service == null) warn("Control is off on the phone. Open LinkDesk on the phone and turn on Pro mode or “Control”.", force = true)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.binary) return
                val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                val msg = try { JSONObject(String(bytes, Charsets.UTF_8)) } catch (_: Exception) { return }
                main.post { if (session === s) handleControl(s, msg) }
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
                    override fun onSetSuccess() { main.post { limitBitrate(s) } }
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

        main.postDelayed({ if (session === s && !s.connected) endSession(s, true) }, 45_000)
    }

    private fun limitBitrate(s: Session) {
        try {
            s.videoSender?.let { sender ->
                val p = sender.parameters
                p.encodings.forEach {
                    it.maxBitrateBps = if (s.dataSaver) 1_200_000 else 10_000_000
                    it.minBitrateBps = if (s.dataSaver) 250_000 else 1_200_000
                    it.maxFramerate = if (s.dataSaver) 24 else 60
                    it.scaleResolutionDownBy = if (s.dataSaver) 1.6 else 1.0
                }
                // Keep motion smooth while scrolling instead of freezing to protect resolution.
                try {
                    val field = p.javaClass.getField("degradationPreference")
                    val value = field.type.enumConstants?.firstOrNull { (it as Enum<*>).name == "BALANCED" }
                    if (value != null) field.set(p, value)
                } catch (_: Throwable) {}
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
        holdAwake(false)
        if (panelOff) setDark(false, quiet = true)
        if (remoteUnlocked) lockPhone()   // the Mac went away: don't leave the phone unlocked
        if (running) setStatus(if (sig?.isOpen == true) "Ready — your Mac can connect" else "Reconnecting to LinkDesk server…")
    }

    /** True while a controller is connected (used by the Share sheet). */
    fun isLinked(): Boolean = session?.connected == true && session?.file?.state() == DataChannel.State.OPEN

    // ---------------------------------------------------------------- control messages

    private fun sendCtl(json: JSONObject) {
        val dc = session?.ctl ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(json.toString().toByteArray(Charsets.UTF_8)), false))
    }

    private fun sendInfo() {
        val bat = try { getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) } catch (_: Exception) { -1 }
        if (screenW == 0) readScreenSize()
        val j = JSONObject().put("t", "info").put("os", "android").put("name", deviceName(this))
            .put("w", screenW).put("h", screenH).put("screen", track != null)
            .put("features", JSONArray(listOf("notif", "calls", "contacts", "wa", "files", "pair")))
            .put("notifAccess", NotifService.isEnabled(this))
            .put("phoneAccess", hasPhonePerms())
            .put("control", ControlService.instance != null || ShellBridge.service != null)
            .put("input2", true)
            .put("scroll", ShellBridge.service != null)
            .put("pro", ShellBridge.service != null)
            .put("unlock", ShellBridge.service != null || ControlService.instance != null)
            .put("dark", panelOff)
        val ls = lockState()
        ls.keys().forEach { k -> if (k != "t") j.put(k, ls.opt(k)) }
        if (bat in 0..100) j.put("bat", bat)
        sendCtl(j)
    }

    // ---------------------------------------------------------------- lock screen & unlock from the Mac

    private fun userUnlocked() = try { getSystemService(UserManager::class.java).isUserUnlocked } catch (_: Throwable) { true }

    private fun lockState(): JSONObject {
        val km = getSystemService(KeyguardManager::class.java)
        val pm = getSystemService(PowerManager::class.java)
        return JSONObject().put("t", "lock")
            .put("locked", km?.isKeyguardLocked == true)
            .put("secure", km?.isDeviceSecure == true)
            .put("screenOn", pm?.isInteractive == true)
            .put("boot", !userUnlocked())
    }

    private fun sendLock(force: Boolean = false) {
        val j = lockState()
        // While the Mac is watching: keep the phone awake, but let a locked phone go dark normally.
        if (session?.mirrorOn == true) holdAwake(!j.optBoolean("locked") || unlocking)
        val k = j.toString()
        if (!force && k == lastLock) return
        lastLock = k
        sendCtl(j)
    }

    private fun registerLockWatch() {
        val r = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                when (i.action) {
                    Intent.ACTION_SCREEN_ON -> if (panelOff) { panelOff = false; sendCtl(JSONObject().put("t", "dark").put("on", false)) }
                    Intent.ACTION_USER_PRESENT, Intent.ACTION_USER_UNLOCKED -> main.postDelayed({
                        val s = session
                        if (s != null && s.mirrorOn && track == null && askedAt == 0L) requestCapture(s)
                        if (i.action == Intent.ACTION_USER_UNLOCKED) { ShellBridge.tryBind(); sendInfo() }
                    }, 600)
                }
                main.postDelayed({ sendLock() }, 250)
            }
        }
        val f = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON); addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT); addAction(Intent.ACTION_USER_UNLOCKED)
        }
        try {
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(r, f, Context.RECEIVER_NOT_EXPORTED) else registerReceiver(r, f)
            lockReceiver = r
        } catch (t: Throwable) { Log.w(TAG, "lock watch", t) }
    }

    /** Turns the phone's screen on (Pro mode: a real wake key; otherwise a tiny invisible screen + wake lock). */
    private fun wakeScreen() {
        if (getSystemService(PowerManager::class.java).isInteractive) return
        ShellBridge.service?.let { try { if (it.key(KeyEvent.KEYCODE_WAKEUP)) return } catch (_: Throwable) {} }
        try {
            startActivity(Intent(this, WakeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
        } catch (_: Throwable) {}
        acquireWake()
    }

    /** Keeps the phone awake while the Mac is looking at it, so it doesn't time out and lock mid-use. */
    @Suppress("DEPRECATION")
    private fun holdAwake(on: Boolean) {
        if (on) {
            if (mirrorWake?.isHeld == true) return
            mirrorWake = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK, "LinkDesk:mirror").apply {
                    setReferenceCounted(false)
                    acquire(4 * 60 * 60_000L)
                }
        } else {
            try { if (mirrorWake?.isHeld == true) mirrorWake?.release() } catch (_: Throwable) {}
            mirrorWake = null
        }
    }

    private fun lockPhone() {
        remoteUnlocked = false
        ShellBridge.service?.let { try { if (it.key(KeyEvent.KEYCODE_SLEEP)) return } catch (_: Throwable) {} }
        ControlService.instance?.lockScreen()
    }

    /** Keeps the phone's own screen dark while the mirror keeps working (Pro mode). */
    private fun setDark(on: Boolean, quiet: Boolean = false) {
        val svc = ShellBridge.service
        if (svc == null) {
            panelOff = false
            if (!quiet) {
                sendCtl(JSONObject().put("t", "dark").put("on", false))
                if (on) warn("Keeping the phone screen dark needs Pro mode.", force = true)
            }
            return
        }
        sendIo.execute {
            val ok = try { svc.panel(!on) } catch (_: Throwable) { false }
            main.post {
                panelOff = on && ok
                if (!quiet) {
                    sendCtl(JSONObject().put("t", "dark").put("on", panelOff))
                    if (on && !ok) warn("This phone doesn't allow its screen to go dark while mirroring.", force = true)
                }
            }
        }
    }

    private fun unlockResult(ok: Boolean, why: String?) {
        val j = JSONObject().put("t", "unlock-result").put("ok", ok)
        if (why != null) j.put("why", why)
        sendCtl(j)
        sendLock(true)
    }

    private fun waitUnlocked(km: KeyguardManager, ms: Long): Boolean {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            if (!km.isKeyguardLocked) return true
            Thread.sleep(150)
        }
        return !km.isKeyguardLocked
    }

    /**
     * Unlocks the phone with the PIN / password typed on the Mac. The PIN is never stored on the
     * phone. At most 3 wrong tries per 30 minutes, so the phone's own wrong-PIN limits are never hit.
     */
    private fun unlockPhone(rawPin: String) {
        val pin = rawPin.take(64)
        if (pin.any { it.code < 32 }) { unlockResult(false, "bad"); return }
        val now = System.currentTimeMillis()
        while (unlockFails.isNotEmpty() && now - unlockFails.first() > 30 * 60_000) unlockFails.removeFirst()
        if (unlockFails.size >= 3) { unlockResult(false, "too-many"); return }
        if (unlocking) return
        val km = getSystemService(KeyguardManager::class.java) ?: run { unlockResult(false, "no-control"); return }
        if (!km.isKeyguardLocked) { wakeScreen(); unlockResult(true, null); return }
        if (ShellBridge.service == null && ControlService.instance == null) { unlockResult(false, "no-control"); return }
        if (km.isDeviceSecure && pin.isEmpty()) { unlockResult(false, "need-pin"); return }
        unlocking = true
        unlockIo.execute {
            var ok = false
            var typed = false
            try {
                main.post { wakeScreen() }
                Thread.sleep(550)
                val shell = ShellBridge.service
                if (shell != null) {
                    try {
                        shell.exec("wm dismiss-keyguard")
                        Thread.sleep(750)
                        if (km.isKeyguardLocked && pin.isNotEmpty() && shell.text(pin)) {
                            typed = true
                            Thread.sleep(150)
                            shell.key(KeyEvent.KEYCODE_ENTER)
                        }
                    } catch (_: Throwable) {}
                    ok = waitUnlocked(km, if (pin.isEmpty()) 1500 else 2500)
                }
                if (!ok && !typed && ControlService.instance != null) {
                    main.post {
                        try {
                            startActivity(Intent(this, WakeActivity::class.java).putExtra("dismiss", true)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
                        } catch (_: Throwable) {}
                    }
                    Thread.sleep(900)
                    if (km.isKeyguardLocked && pin.isNotEmpty()) {
                        for (attempt in 0 until 3) {
                            typed = ControlService.instance?.enterPin(pin) ?: false
                            if (typed) break
                            ControlService.instance?.swipeUp()
                            Thread.sleep(900)
                        }
                    }
                    ok = waitUnlocked(km, 3000)
                }
            } catch (_: Throwable) {}
            main.post {
                unlocking = false
                when {
                    ok -> {
                        unlockFails.clear()
                        remoteUnlocked = true
                        unlockResult(true, null)
                        session?.let { if (it.mirrorOn && track == null) requestCapture(it) }
                    }
                    typed -> { unlockFails.addLast(System.currentTimeMillis()); unlockResult(false, "wrong") }
                    else -> unlockResult(false, "no-pad")
                }
            }
        }
    }

    private fun warn(text: String, force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastWarn < 5000) return
        lastWarn = now
        sendCtl(JSONObject().put("t", "warn").put("s", text))
    }

    private fun granted(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
    private fun hasPhonePerms() = granted(Manifest.permission.CALL_PHONE) && granted(Manifest.permission.READ_PHONE_STATE)

    private fun handleControl(s: Session, m: JSONObject) {
        when (m.optString("t")) {
            "mirror" -> {
                s.mirrorOn = m.optBoolean("on")
                if (s.mirrorOn) {
                    idleStop?.let { main.removeCallbacks(it) }
                    sendLock(true)
                    if (!userUnlocked()) { sendMirror(s, "boot"); return }   // restarted: unlock first
                    holdAwake(true)
                    wakeScreen()
                    if (track != null) { attachTrack(s); sendMirror(s, "on") } else requestCapture(s)
                } else {
                    detachTrack(s)
                    sendMirror(s, "off")
                    if (captureKind == "shell") scheduleIdleStop()
                    holdAwake(false)
                    if (panelOff) setDark(false, quiet = true)
                    if (m.optBoolean("lock") && remoteUnlocked) main.postDelayed({ lockPhone() }, 300)
                }
            }
            "unlock" -> unlockPhone(m.optString("pin"))
            "wake" -> wakeScreen()
            "dark" -> setDark(m.optBoolean("on"))
            "quality" -> {
                s.dataSaver = m.optBoolean("save")
                limitBitrate(s)
            }
            "pair-req" -> {
                val did = m.optString("did").take(64)
                if (did.isBlank()) return
                val nm = m.optString("name").ifBlank { s.name }.take(60)
                val key = Prefs.addPaired(this, did, nm)
                s.paired = true
                s.name = nm
                connectedTo = nm
                setStatus("Connected")
                sendCtl(JSONObject().put("t", "paired").put("key", key).put("id", Prefs.deviceId(this)).put("name", deviceName(this)))
            }
            "unpair" -> {
                s.did?.let { Prefs.removePaired(this, it) }
                s.paired = false
                onStatus?.invoke()
            }
            "sub" -> {
                s.subNotif = m.optBoolean("notif", true)
                if (s.subNotif) {
                    NotifService.instance?.let { sendCtl(JSONObject().put("t", "notif-snapshot").put("items", it.snapshot())) }
                    if (callState != "idle") sendCall()
                }
            }
            "notif-reply" -> {
                val ok = NotifService.instance?.reply(m.optString("key"), m.optString("text")) ?: false
                sendCtl(JSONObject().put("t", "notif-replied").put("key", m.optString("key")).put("ok", ok))
                if (!ok) warn("Couldn't reply to that one — open it in the phone window instead.", force = true)
            }
            "notif-action" -> NotifService.instance?.action(m.optString("key"), m.optInt("i"))
            "notif-open" -> {
                val ok = NotifService.instance?.open(m.optString("key")) ?: false
                if (!ok) warn("Couldn't open that notification.")
            }
            "notif-dismiss" -> NotifService.instance?.dismiss(m.optString("key"))
            "call-answer" -> answerCall()
            "call-end" -> endCall()
            "dial" -> dial(m.optString("number"))
            "contacts" -> searchContacts(m.optString("q"))
            "wa" -> openWhatsApp(m.optString("number"), m.optString("text"), m.optBoolean("send"))
            "launch" -> launchApp(m.optString("pkg"))
            "clip" -> setClipboard(m.optString("s"))
            "paste" -> {
                val text = m.optString("s")
                if (ShellBridge.service != null) { pasteViaShell(text); return }
                val svc = ControlService.instance
                if (svc == null || !svc.typeText(text)) {
                    setClipboard(text)
                    warn("No text box is selected on the phone, so the text was copied to its clipboard instead.", force = true)
                }
            }
            else -> {
                if (shellInput(m)) return
                val svc = ControlService.instance
                if (svc == null) {
                    warn("Control is off on the phone. Open LinkDesk on the phone and turn on Pro mode or “Control”.")
                    return
                }
                if (!svc.handle(m)) {
                    when (m.optString("t")) {
                        "text", "bksp", "enter" -> warn("Click a text box on the phone first.")
                    }
                }
            }
        }
    }

    private fun scheduleIdleStop() {
        idleStop?.let { main.removeCallbacks(it) }
        val r = Runnable { if (session?.mirrorOn != true && captureKind == "shell") stopCapture() }
        idleStop = r
        main.postDelayed(r, 120_000)
    }

    private fun px(m: JSONObject, kx: String = "x", ky: String = "y"): Pair<Float, Float> {
        if (screenW == 0) readScreenSize()
        val x = m.optDouble(kx, 0.5).let { if (it.isNaN()) 0.5 else it }.coerceIn(0.0, 1.0) * (screenW - 1)
        val y = m.optDouble(ky, 0.5).let { if (it.isNaN()) 0.5 else it }.coerceIn(0.0, 1.0) * (screenH - 1)
        return x.toFloat() to y.toFloat()
    }

    private fun pasteViaShell(text: String) {
        setClipboard(text)
        main.postDelayed({ try { ShellBridge.service?.key(KeyEvent.KEYCODE_PASTE) } catch (_: Throwable) {} }, 60)
    }

    /** Pro mode input: real touches, mouse-wheel scrolling and keys. Returns false if not handled. */
    private fun shellInput(m: JSONObject): Boolean {
        val svc = ShellBridge.service ?: return false
        try {
            when (m.optString("t")) {
                "td" -> { val (x, y) = px(m); svc.touch(MotionEvent.ACTION_DOWN, x, y) }
                "tm" -> { val (x, y) = px(m); svc.touch(MotionEvent.ACTION_MOVE, x, y) }
                "tu" -> { val (x, y) = px(m); svc.touch(MotionEvent.ACTION_UP, x, y) }
                "tap" -> {
                    val (x, y) = px(m)
                    svc.touch(MotionEvent.ACTION_DOWN, x, y)
                    main.postDelayed({ try { svc.touch(MotionEvent.ACTION_UP, x, y) } catch (_: Throwable) {} }, 40)
                }
                "long" -> {
                    val (x, y) = px(m)
                    svc.touch(MotionEvent.ACTION_DOWN, x, y)
                    main.postDelayed({ try { svc.touch(MotionEvent.ACTION_UP, x, y) } catch (_: Throwable) {} }, m.optLong("d", 700).coerceIn(550, 3000))
                }
                "swipe" -> {
                    val pts = m.optJSONArray("pts") ?: return true
                    val d = m.optLong("d", 300).coerceIn(50, 5000)
                    sendIo.execute {
                        try {
                            val n = pts.length()
                            for (i in 0 until n) {
                                val p = pts.optJSONArray(i) ?: continue
                                val (x, y) = px(JSONObject().put("x", p.optDouble(0)).put("y", p.optDouble(1)))
                                svc.touch(if (i == 0) MotionEvent.ACTION_DOWN else if (i == n - 1) MotionEvent.ACTION_UP else MotionEvent.ACTION_MOVE, x, y)
                                if (i < n - 1) Thread.sleep((d / max(1, n - 1)).coerceAtLeast(4))
                            }
                        } catch (_: Throwable) {}
                    }
                }
                "scroll" -> {
                    val (x, y) = px(m)
                    svc.scroll(x, y, -m.optDouble("dx", 0.0).toFloat(), -m.optDouble("dy", 0.0).toFloat())
                }
                "key" -> when (m.optString("k")) {
                    "back" -> svc.key(KeyEvent.KEYCODE_BACK)
                    "home" -> svc.key(KeyEvent.KEYCODE_HOME)
                    "recents" -> svc.key(KeyEvent.KEYCODE_APP_SWITCH)
                    "notifs" -> sendIo.execute { try { svc.exec("cmd statusbar expand-notifications") } catch (_: Throwable) {} }
                    "quick" -> sendIo.execute { try { svc.exec("cmd statusbar expand-settings") } catch (_: Throwable) {} }
                    "lock" -> svc.key(KeyEvent.KEYCODE_SLEEP)
                    "power" -> svc.key(KeyEvent.KEYCODE_POWER)
                    "shot" -> svc.key(KeyEvent.KEYCODE_SYSRQ)
                    else -> return false
                }
                "text" -> { val t = m.optString("s"); if (t.isNotEmpty() && !svc.text(t)) pasteViaShell(t) }
                "bksp" -> svc.key(KeyEvent.KEYCODE_DEL)
                "enter" -> svc.key(KeyEvent.KEYCODE_ENTER)
                else -> return false
            }
            return true
        } catch (t: Throwable) {
            Log.w(TAG, "shell input", t)
            return false
        }
    }

    // ---------------------------------------------------------------- QR pairing

    fun isSignalOpen() = sig?.isOpen == true

    /** Called after scanning the QR code shown on a Mac / browser: tell it who we are; it then connects with the code. */
    fun qrPair(peer: String, code: String): Boolean {
        val sg = sig ?: return false
        if (!sg.isOpen || !peer.startsWith(Config.PREFIX) || code.length < 8) return false
        pairCodes[code] = System.currentTimeMillis() + 120_000
        sg.send("ANSWER", peer, JSONObject().put("k", "scan").put("id", Prefs.deviceId(this)).put("name", deviceName(this)))
        return true
    }

    private fun setClipboard(s: String) {
        try {
            (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("LinkDesk", s))
        } catch (t: Throwable) { Log.w(TAG, "clipboard", t) }
    }

    // ---------------------------------------------------------------- notifications → controller

    fun onPhoneNotification(j: JSONObject) {
        val s = session ?: return
        if (!s.connected || !s.subNotif) return
        sendCtl(j)
    }

    fun onPhoneNotificationRemoved(key: String) {
        val s = session ?: return
        if (!s.connected || !s.subNotif) return
        sendCtl(JSONObject().put("t", "notif-removed").put("key", key))
    }

    // ---------------------------------------------------------------- calls

    @Suppress("DEPRECATION")
    fun registerCallWatch() {
        if (!granted(Manifest.permission.READ_PHONE_STATE) || telephonyCallback != null || phoneListener != null) return
        val tm = getSystemService(TelephonyManager::class.java) ?: return
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) { main.post { onCallState(state) } }
                }
                tm.registerTelephonyCallback(mainExecutor, cb)
                telephonyCallback = cb
            } else {
                val l = object : PhoneStateListener() {
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) { main.post { onCallState(state) } }
                }
                tm.listen(l, PhoneStateListener.LISTEN_CALL_STATE)
                phoneListener = l
            }
        } catch (t: Throwable) { Log.w(TAG, "call watch", t) }
    }

    @Suppress("DEPRECATION")
    private fun unregisterCallWatch() {
        val tm = getSystemService(TelephonyManager::class.java) ?: return
        try {
            if (Build.VERSION.SDK_INT >= 31) (telephonyCallback as? TelephonyCallback)?.let { tm.unregisterTelephonyCallback(it) }
            phoneListener?.let { tm.listen(it, PhoneStateListener.LISTEN_NONE) }
        } catch (_: Throwable) {}
        telephonyCallback = null
        phoneListener = null
    }

    private fun onCallState(state: Int) {
        callState = when (state) {
            TelephonyManager.CALL_STATE_RINGING -> "ringing"
            TelephonyManager.CALL_STATE_OFFHOOK -> "active"
            else -> "idle"
        }
        // The caller's name arrives in the dialer's notification a moment later.
        main.postDelayed({ sendCall() }, if (callState == "ringing") 600 else 0)
    }

    private fun sendCall() {
        val s = session ?: return
        if (!s.connected || !s.subNotif) return
        val name = NotifService.instance?.callName ?: ""
        sendCtl(JSONObject().put("t", "call").put("state", callState).put("name", name))
    }

    @Suppress("DEPRECATION", "MissingPermission")
    private fun answerCall() {
        if (NotifService.instance?.callButton(true) == true) return
        if (Build.VERSION.SDK_INT >= 26 && granted(Manifest.permission.ANSWER_PHONE_CALLS)) {
            try { getSystemService(TelecomManager::class.java).acceptRingingCall(); return } catch (t: Throwable) { Log.w(TAG, "answer", t) }
        }
        warn("Couldn't answer from here — use the phone window.", force = true)
    }

    @Suppress("DEPRECATION", "MissingPermission")
    private fun endCall() {
        if (Build.VERSION.SDK_INT >= 28 && granted(Manifest.permission.ANSWER_PHONE_CALLS)) {
            try { if (getSystemService(TelecomManager::class.java).endCall()) return } catch (t: Throwable) { Log.w(TAG, "end", t) }
        }
        if (NotifService.instance?.callButton(false) == true) return
        warn("Couldn't hang up from here — use the phone window.", force = true)
    }

    private fun dial(raw: String) {
        val number = raw.filter { it.isDigit() || it == '+' || it == '*' || it == '#' }
        if (number.isEmpty()) return
        val action = if (granted(Manifest.permission.CALL_PHONE)) Intent.ACTION_CALL else Intent.ACTION_DIAL
        try {
            startActivity(Intent(action, Uri.parse("tel:" + Uri.encode(number))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            if (action == Intent.ACTION_DIAL) warn("Calls aren't allowed yet — tap the call button in the phone window, or allow Calls in LinkDesk on the phone.", force = true)
        } catch (t: Throwable) { warn("Couldn't start the call.", force = true) }
    }

    private fun searchContacts(q: String) {
        if (!granted(Manifest.permission.READ_CONTACTS)) {
            warn("Allow Contacts in LinkDesk on the phone to search them here.", force = true)
            return
        }
        io.execute {
            val items = JSONArray()
            try {
                val like = "%" + q.trim() + "%"
                val sel = if (q.isBlank()) null else
                    "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} LIKE ? OR ${ContactsContract.CommonDataKinds.Phone.NUMBER} LIKE ?"
                val args = if (q.isBlank()) null else arrayOf(like, like)
                contentResolver.query(
                    ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                    arrayOf(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER),
                    sel, args, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC"
                )?.use { c ->
                    val seen = HashSet<String>()
                    while (c.moveToNext() && items.length() < 40) {
                        val name = c.getString(0) ?: continue
                        val num = c.getString(1) ?: continue
                        val norm = num.filter { it.isDigit() }.takeLast(10)
                        if (!seen.add("$name|$norm")) continue
                        items.put(JSONObject().put("name", name).put("number", num))
                    }
                }
            } catch (t: Throwable) { Log.w(TAG, "contacts", t) }
            main.post { sendCtl(JSONObject().put("t", "contacts").put("q", q).put("items", items)) }
        }
    }

    private fun openWhatsApp(rawNumber: String, text: String, autoSend: Boolean) {
        var digits = rawNumber.filter { it.isDigit() }
        if (digits.length == 10) digits = "91$digits" // Indian mobile number without country code
        if (digits.length == 11 && digits.startsWith("0")) digits = "91" + digits.drop(1)
        if (digits.isEmpty()) { warn("Type a phone number.", force = true); return }
        val uri = Uri.parse("https://api.whatsapp.com/send?phone=$digits&text=" + Uri.encode(text))
        val pkg = listOf("com.whatsapp", "com.whatsapp.w4b").firstOrNull {
            try { packageManager.getPackageInfo(it, 0); true } catch (_: Exception) { false }
        }
        try {
            val i = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (pkg != null) i.setPackage(pkg)
            if (autoSend && text.isNotBlank()) ControlService.instance?.armWhatsAppSend()
            startActivity(i)
        } catch (t: Throwable) { warn("Couldn't open WhatsApp.", force = true) }
    }

    private fun launchApp(pkg: String) {
        val i = packageManager.getLaunchIntentForPackage(pkg) ?: return
        try { startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Throwable) {}
    }

    // ---------------------------------------------------------------- phone → controller (Share sheet)

    fun sendTextToMac(text: String): Boolean {
        if (!isLinked()) return false
        sendCtl(JSONObject().put("t", "clip-to-mac").put("s", text))
        return true
    }

    /** Sends shared files to the connected Mac. [progress] gets (fileIndex, percent, done, ok). */
    fun sendFiles(ctx: Context, uris: List<Uri>, progress: (Int, Int, Boolean, Boolean) -> Unit) {
        val dc = session?.file
        if (dc == null || dc.state() != DataChannel.State.OPEN) { progress(0, 0, true, false); return }
        sendIo.execute {
            var ok = true
            uris.forEachIndexed { idx, uri ->
                try {
                    var name = "file"
                    var size = -1L
                    ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            c.getString(0)?.let { name = it }
                            if (!c.isNull(1)) size = c.getLong(1)
                        }
                    }
                    val mime = ctx.contentResolver.getType(uri) ?: "application/octet-stream"
                    val id = randomAlnum(8)
                    dc.send(DataChannel.Buffer(ByteBuffer.wrap(JSONObject().put("t", "fs").put("id", id).put("name", name)
                        .put("size", size).put("mime", mime).toString().toByteArray()), false))
                    var sent = 0L
                    var lastPct = -1
                    ctx.contentResolver.openInputStream(uri)?.use { input ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            var waited = 0
                            while (dc.bufferedAmount() > 1024 * 1024) {
                                Thread.sleep(15); waited += 15
                                if (dc.state() != DataChannel.State.OPEN || waited > 60_000) throw IOException("channel closed")
                            }
                            dc.send(DataChannel.Buffer(ByteBuffer.wrap(buf.copyOf(n)), true))
                            sent += n
                            val pct = if (size > 0) (sent * 100 / size).toInt() else 0
                            if (pct != lastPct) { lastPct = pct; progress(idx, pct, false, true) }
                        }
                    } ?: throw IOException("can't open")
                    dc.send(DataChannel.Buffer(ByteBuffer.wrap(JSONObject().put("t", "fe").put("id", id).toString().toByteArray()), false))
                } catch (t: Throwable) {
                    Log.w(TAG, "send file", t)
                    ok = false
                }
            }
            progress(uris.size - 1, 100, true, ok)
        }
    }

    // ---------------------------------------------------------------- files from the controller (io thread)

    private fun openFile(s: Session, id: String, rawName: String, mime: String) {
        closeFile(s, false)
        if (!userUnlocked()) { fileReply(s, id, false, null); return }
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
            acquire(60_000L)
        }
    }

    private fun releaseWake() {
        try { if (wake?.isHeld == true) wake?.release() } catch (_: Throwable) {}
        wake = null
    }

    // ---------------------------------------------------------------- teardown

    override fun onDestroy() {
        ShellBridge.removeListener(shellListener)
        idleStop?.let { main.removeCallbacks(it) }
        main.removeCallbacks(lockPoll)
        lockReceiver?.let { try { unregisterReceiver(it) } catch (_: Throwable) {} }
        lockReceiver = null
        session?.let { endSession(it, true) }
        running = false
        connectedTo = null
        sig?.close(); sig = null
        unregisterCallWatch()
        stopCapture()
        try { factory?.dispose() } catch (_: Throwable) {}
        factory = null
        try { eglBase?.release() } catch (_: Throwable) {}
        eglBase = null
        releaseWake()
        io.shutdown()
        sendIo.shutdown()
        unlockIo.shutdown()
        status = "Off"
        instance = null
        onStatus?.invoke()
        super.onDestroy()
    }
}
