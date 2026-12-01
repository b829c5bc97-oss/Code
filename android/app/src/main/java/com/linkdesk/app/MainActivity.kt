package com.linkdesk.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.text.format.DateUtils
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlin.math.roundToInt

class MainActivity : Activity() {

    companion object {
        private const val REQ_NOTIF = 12
        private const val REQ_PHONE = 13
        private const val BG = 0xFF0B0D12.toInt()
        private const val CARD = 0xFF151923.toInt()
        private const val LINE = 0xFF242A38.toInt()
        private const val FIELD = 0xFF0E1118.toInt()
        private const val TEXT = 0xFFEEF1F7.toInt()
        private const val MUTED = 0xFF8B93A7.toInt()
        private const val ACCENT = 0xFF4F8CFF.toInt()
        private const val ACCENT2 = 0xFF7C5CFF.toInt()
        private const val OK = 0xFF2FD18B.toInt()
        private const val WARN = 0xFFFFB547.toInt()
        private const val BTN = 0xFF222838.toInt()
        private val PHONE_PERMS = arrayOf(
            Manifest.permission.CALL_PHONE, Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.ANSWER_PHONE_CALLS, Manifest.permission.READ_CONTACTS
        )
    }

    private lateinit var heroDot: View
    private lateinit var heroTitle: TextView
    private lateinit var heroSub: TextView
    private lateinit var heroBtn: TextView
    private lateinit var screenBtn: TextView
    private lateinit var setupTitle: TextView
    private lateinit var pinView: TextView
    private lateinit var pairedBox: LinearLayout
    private lateinit var swAlways: Switch
    private lateinit var swAuto: Switch
    private val rows = ArrayList<Triple<TextView, TextView, () -> Boolean>>()
    private var pinShown = false
    private lateinit var proChip: TextView
    private lateinit var proBtn: TextView
    private val shellL: () -> Unit = { refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION") run { window.statusBarColor = BG; window.navigationBarColor = BG }
        ShellBridge.init(this)
        ShellBridge.tryBind()
        setContentView(build())
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIF)
        if (!Prefs.firstRunDone(this)) {
            Prefs.setFirstRunDone(this)
            try { HostService.start(this) } catch (_: Exception) {}
        }
    }

    override fun onResume() {
        super.onResume()
        HostService.onStatus = { runOnUiThread { refresh() } }
        ShellBridge.addListener(shellL)
        ShellBridge.tryBind()
        refresh()
    }

    override fun onPause() {
        super.onPause()
        HostService.onStatus = null
        ShellBridge.removeListener(shellL)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_PHONE) HostService.instance?.registerCallWatch()
        refresh()
    }

    // ------------------------------------------------------------------ UI

    private fun build(): View {
        val scroll = ScrollView(this).apply { setBackgroundColor(BG); isFillViewport = true }
        scroll.padForSystemBars()
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(20), dp(18), dp(32))
        }
        scroll.addView(col)

        col.addView(row().apply {
            addView(ImageView(context).apply {
                setImageResource(R.drawable.ic_launcher)
                layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
            })
            addView(text("LinkDesk", 24f, TEXT, true).apply { setPadding(dp(10), 0, 0, 0) })
        })
        col.addView(space(16))

        // ---- hero status
        val hero = card(); col.addView(hero)
        hero.addView(row().apply {
            heroDot = View(context).apply {
                layoutParams = LinearLayout.LayoutParams(dp(12), dp(12)).apply { marginEnd = dp(10) }
            }
            addView(heroDot)
            heroTitle = text("", 19f, TEXT, true)
            addView(heroTitle)
        })
        heroSub = text("", 14f, MUTED).apply { setPadding(0, dp(6), 0, dp(14)) }
        hero.addView(heroSub)
        heroBtn = pill("", ACCENT, TEXT, gradient = true).apply { setOnClickListener { toggleOn() } }
        hero.addView(heroBtn)
        screenBtn = pill("Share screen now (so your Mac never has to ask)", BTN, TEXT, small = true).apply {
            setOnClickListener { startActivity(Intent(this@MainActivity, CaptureRequestActivity::class.java)) }
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(10) }
        }
        hero.addView(screenBtn)

        // ---- setup checklist
        val setup = card(); col.addView(setup)
        setupTitle = text("", 17f, TEXT, true)
        setup.addView(setupTitle)
        setup.addView(text("Each one is a single switch. You only do this once.", 13f, MUTED).apply { setPadding(0, dp(4), 0, dp(8)) })
        proChip = TextView(this).apply {
            textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(8) }
        }
        proBtn = pill("Set up", ACCENT, TEXT, small = true).apply { setOnClickListener { proAction() } }
        setup.addView(row().apply {
            setPadding(0, dp(9), 0, dp(9))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                addView(text("Pro mode  ★", 15f, TEXT, true))
                addView(text("No “share screen” prompts, sharper picture, smooth scrolling (uses the free Shizuku app)", 12f, MUTED))
            })
            addView(proChip)
            addView(proBtn)
        })
        setup.addView(accessRow("Control", "Tap and type from your Mac (backup when Pro mode is off)", "Turn on", { ControlService.isEnabled(this) }) { openAccessibility() })
        setup.addView(accessRow("Notifications", "See and reply to WhatsApp & messages on your Mac", "Turn on", { NotifService.isEnabled(this) }) { openNotifAccess() })
        setup.addView(accessRow("Calls & contacts", "Answer, hang up and call from your Mac", "Allow", { phonePermsGranted() }) { requestPermissions(PHONE_PERMS, REQ_PHONE) })
        setup.addView(accessRow("Keep running", "Stops Android from closing LinkDesk", "Allow", {
            getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        }) { askBattery() })

        // ---- paired Macs
        val paired = card(); col.addView(paired)
        paired.addView(text("Your Macs", 17f, TEXT, true))
        pairedBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(6), 0, 0) }
        paired.addView(pairedBox)

        // ---- pair a new Mac
        val pair = card(); col.addView(pair)
        pair.addView(text("Pair a new Mac", 17f, TEXT, true))
        pair.addView(text("On your Mac open LinkDesk → Pair phone, and type these once. From any other computer or phone, anywhere: open b829c5bc97-oss.github.io/Code in a browser.", 13f, MUTED).apply { setPadding(0, dp(4), 0, dp(12)) })
        pair.addView(pill("📷  Scan QR code on your Mac or browser", ACCENT, TEXT, gradient = true).apply { setOnClickListener { scanToPair() } })
        pair.addView(text("Or type these instead:", 13f, MUTED).apply { setPadding(0, dp(14), 0, dp(6)) })
        pair.addView(label("Phone ID"))
        pair.addView(text(fmtId(Prefs.deviceId(this)), 28f, TEXT, true).apply {
            letterSpacing = 0.08f
            setOnClickListener { copy(Prefs.deviceId(this@MainActivity)); toast("ID copied") }
        })
        pair.addView(space(10))
        pair.addView(label("PIN"))
        val pinRow = row()
        pinView = text("", 22f, TEXT, true).apply {
            letterSpacing = 0.12f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        pinRow.addView(pinView)
        val showBtn = pill("Show", BTN, TEXT, small = true)
        showBtn.setOnClickListener { pinShown = !pinShown; showBtn.text = if (pinShown) "Hide" else "Show"; refresh() }
        pinRow.addView(showBtn)
        pinRow.addView(space(8, horizontal = true))
        pinRow.addView(pill("Change", BTN, TEXT, small = true).apply { setOnClickListener { changePin() } })
        pair.addView(pinRow)

        // ---- options
        val opts = card(); col.addView(opts)
        opts.addView(text("Options", 17f, TEXT, true))
        swAlways = switchRow(opts, "Start automatically", "Turn LinkDesk on when the phone restarts") { Prefs.setAlwaysOn(this, it) }
        swAuto = switchRow(opts, "Let my Mac start screen sharing", "Your paired Mac can show your screen without you tapping “Start”") { Prefs.setAutoAccept(this, it) }

        // ---- control the Mac
        val c3 = card(); col.addView(c3)
        c3.addView(text("Use your Mac from this phone", 17f, TEXT, true))
        c3.addView(text("Open LinkDesk on the Mac, then type the Mac's ID and PIN.", 13f, MUTED).apply { setPadding(0, dp(4), 0, dp(12)) })
        c3.addView(pill("Open remote screen", BTN, TEXT).apply {
            setOnClickListener { startActivity(Intent(this@MainActivity, ControllerActivity::class.java)) }
        })

        // ---- connection booster (TURN)
        val c4 = card(); col.addView(c4)
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        c4.addView(text("Connection booster (optional)  ▾", 15f, MUTED).apply {
            setOnClickListener { box.visibility = if (box.visibility == View.GONE) View.VISIBLE else View.GONE }
        })
        box.addView(text("A free relay is already built in. Only add your own TURN server if connections are slow or fail.", 13f, MUTED).apply {
            setPadding(0, dp(8), 0, dp(8))
        })
        val fUrl = field("turn:server:3478", Prefs.turnUrl(this))
        val fUser = field("Username", Prefs.turnUser(this))
        val fPass = field("Password", Prefs.turnPass(this), password = true)
        box.addView(fUrl); box.addView(fUser); box.addView(fPass)
        box.addView(pill("Save", BTN, TEXT, small = true).apply {
            setOnClickListener {
                Prefs.setTurn(this@MainActivity, fUrl.text.toString(), fUser.text.toString(), fPass.text.toString())
                toast("Saved")
            }
        })
        c4.addView(box)

        col.addView(text("Nobody can connect without your PIN or a Mac you paired. Turn LinkDesk off any time from its notification.", 12f, MUTED).apply {
            setPadding(dp(4), dp(4), dp(4), 0)
        })
        return scroll
    }

    private fun refresh() {
        val running = HostService.running
        val who = HostService.connectedTo
        val (dotColor, title, sub) = when {
            !running -> Triple(MUTED, "LinkDesk is off", "Turn it on so your Mac can reach this phone.")
            who != null -> Triple(OK, "Connected to $who", if (HostService.screenOn) "Your screen can be shown on the Mac." else "Notifications, calls and files are linked.")
            else -> Triple(ACCENT, "Ready", "Your Mac can connect any time. ${HostService.status}")
        }
        heroDot.background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dotColor) }
        heroTitle.text = title
        heroSub.text = sub
        heroBtn.text = if (running) "Turn off" else "Turn on"
        screenBtn.visibility = if (running && !HostService.screenOn) View.VISIBLE else View.GONE

        var done = 0
        rows.forEach { (chip, btn, check) ->
            val on = check()
            if (on) done++
            chip.text = if (on) "On ✓" else "Off"
            chip.setTextColor(if (on) OK else WARN)
            chip.background = GradientDrawable().apply { setColor(if (on) 0x222FD18B else 0x22FFB547); cornerRadius = dp(10).toFloat() }
            btn.visibility = if (on) View.GONE else View.VISIBLE
        }
        val ps = ShellBridge.state(this)
        val proOn = ps == ShellBridge.State.READY
        proChip.text = if (proOn) "On ✓" else if (ps == ShellBridge.State.CONNECTING) "…" else "Off"
        proChip.setTextColor(if (proOn) OK else WARN)
        proChip.background = GradientDrawable().apply { setColor(if (proOn) 0x222FD18B else 0x22FFB547); cornerRadius = dp(10).toFloat() }
        proBtn.visibility = if (proOn) View.GONE else View.VISIBLE
        proBtn.text = when (ps) {
            ShellBridge.State.NOT_INSTALLED -> "Get Shizuku"
            ShellBridge.State.NOT_RUNNING -> "How to start"
            ShellBridge.State.NO_PERMISSION -> "Allow"
            else -> "Connect"
        }
        if (proOn) done++
        if (Build.MANUFACTURER.equals("samsung", true) && !Prefs.flag(this, "samsungTips") &&
            getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) {
            Prefs.setFlag(this, "samsungTips")
            samsungTips()
        }
        val total = rows.size + 1
        setupTitle.text = if (done == total) "All set ✓" else "Set up access  ($done of $total)"

        val pin = Prefs.pin(this)
        pinView.text = if (pinShown) pin else "•".repeat(pin.length.coerceAtMost(8))
        swAlways.isChecked = Prefs.alwaysOn(this)
        swAuto.isChecked = Prefs.autoAccept(this)

        pairedBox.removeAllViews()
        val list = Prefs.pairedList(this)
        if (list.isEmpty()) {
            pairedBox.addView(text("No Mac paired yet. Pair one below — after that it connects by itself.", 13f, MUTED))
        } else list.forEach { p ->
            pairedBox.addView(row().apply {
                setPadding(0, dp(8), 0, dp(8))
                addView(LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                    addView(text("💻  " + p.name, 15f, TEXT, true))
                    addView(text("Paired " + DateUtils.getRelativeTimeSpanString(p.added), 12f, MUTED))
                })
                addView(pill("Remove", BTN, TEXT, small = true).apply {
                    setOnClickListener {
                        AlertDialog.Builder(this@MainActivity, android.R.style.Theme_Material_Dialog_Alert)
                            .setTitle("Remove ${p.name}?")
                            .setMessage("It will need the ID and PIN again to connect.")
                            .setPositiveButton("Remove") { _, _ -> Prefs.removePaired(this@MainActivity, p.did); refresh() }
                            .setNegativeButton("Cancel", null).show()
                    }
                })
            })
        }
    }

    // ------------------------------------------------------------------ actions

    private fun toggleOn() {
        if (HostService.running) {
            stopService(Intent(this, HostService::class.java))
            heroBtn.postDelayed({ refresh() }, 400)
        } else {
            HostService.start(this)
            heroBtn.postDelayed({ refresh() }, 600)
        }
    }

    private fun proAction() {
        when (ShellBridge.state(this)) {
            ShellBridge.State.NOT_INSTALLED -> {
                AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                    .setTitle("Pro mode")
                    .setMessage(
                        "Pro mode uses Shizuku, a free and widely used app that gives LinkDesk “developer” rights — the same way the popular scrcpy tool works.\n\n" +
                            "With it: no “share screen” prompts (even after the phone locks), a sharper picture, smooth scrolling, reliable typing, " +
                            "unlocking with your PIN from the Mac, and LinkDesk switches on all its permissions by itself.\n\n" +
                            "Step 1: download Shizuku. Use the version that starts by itself after a restart (free, open source, by thedjchi) — " +
                            "tap Download, then open the .apk file from the page."
                    )
                    .setPositiveButton("Download") { _, _ -> openStore() }
                    .setNegativeButton("Later", null).show()
            }
            ShellBridge.State.NOT_RUNNING -> showShizukuSteps()
            ShellBridge.State.NO_PERMISSION -> ShellBridge.requestPermission()
            else -> { ShellBridge.tryBind(); toast("Connecting to Pro mode…") }
        }
    }

    /** The start-on-boot version of Shizuku (thedjchi's fork): same app, but it restarts itself after a phone restart. */
    private fun openStore() {
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/thedjchi/Shizuku/releases/latest"))) }
        catch (_: Exception) { toast("Open github.com/thedjchi/Shizuku in your browser") }
    }

    private fun showShizukuSteps() {
        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Start Shizuku (one time)")
            .setMessage(
                "1. Settings → About phone → Software information → tap “Build number” 7 times (turns on Developer options).\n" +
                    "2. Connect the phone to Wi-Fi.\n" +
                    "3. Open Shizuku → “Start via Wireless debugging” → Pairing, and follow its steps (it asks for a code from Settings → Developer options → Wireless debugging → Pair device with pairing code).\n" +
                    "4. Tap Start in Shizuku.\n" +
                    "5. In Shizuku → Settings, turn on “Start on boot” and “Watchdog”.\n" +
                    "6. Come back here and tap “Allow”.\n\n" +
                    "That's it — after a phone restart Shizuku starts again by itself once the phone is on Wi-Fi, and LinkDesk reconnects to it.\n\n" +
                    "If Wireless debugging won't turn on: Settings → Security and privacy → Auto Blocker → off."
            )
            .setPositiveButton("Open Shizuku") { _, _ ->
                val i = packageManager.getLaunchIntentForPackage(ShellBridge.SHIZUKU_PKG)
                if (i != null) startActivity(i) else openStore()
            }
            .setNeutralButton("Developer options") { _, _ ->
                try { startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) } catch (_: Exception) {
                    try { startActivity(Intent(Settings.ACTION_DEVICE_INFO_SETTINGS)) } catch (_: Exception) {}
                }
            }
            .setNegativeButton("Close", null).show()
    }

    // ------------------------------------------------------------------ QR pairing

    private fun scanToPair() {
        val opts = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        try {
            GmsBarcodeScanning.getClient(this, opts).startScan()
                .addOnSuccessListener { b -> handleScan(b.rawValue ?: "") }
                .addOnFailureListener { toast("Couldn't open the scanner. Type the ID and PIN instead.") }
        } catch (t: Throwable) { toast("Couldn't open the scanner. Type the ID and PIN instead.") }
    }

    private fun handleScan(raw: String) {
        val parts = raw.split(':')
        if (parts.size < 3 || parts[0] != "LINKDESK1") { toast("That isn't a LinkDesk pairing code."); return }
        val peer = parts[1]
        val code = parts[2]
        val name = if (parts.size > 3) Uri.decode(parts.subList(3, parts.size).joinToString(":")) else "your Mac"
        if (!HostService.running) HostService.start(this)
        toast("Pairing with $name…")
        var tries = 0
        val h = android.os.Handler(mainLooper)
        val attempt = object : Runnable {
            override fun run() {
                val svc = HostService.instance
                if (svc != null && svc.isSignalOpen() && svc.qrPair(peer, code)) return
                if (++tries < 40) h.postDelayed(this, 250) else toast("Couldn't reach the internet. Try again.")
            }
        }
        h.post(attempt)
    }

    private fun phonePermsGranted() = PHONE_PERMS.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun openAccessibility() {
        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Turn on Control")
            .setMessage(
                "On the next screen:\n\n" +
                    "1. Tap “Installed apps” (or “Downloaded apps”), then “LinkDesk remote control”.\n" +
                    "2. Turn it on and tap Allow.\n\n" +
                    "If it says “Restricted setting”: tap “Open App info” below, tap ⋮ at the top right, choose “Allow restricted settings”, then try again."
            )
            .setPositiveButton("Open settings") { _, _ ->
                try { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) } catch (_: Exception) {}
            }
            .setNeutralButton("Open App info") { _, _ ->
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun openNotifAccess() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                    .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, ComponentName(this, NotifService::class.java).flattenToString()))
            } else startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        } catch (_: Exception) {
            try { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) } catch (_: Exception) {}
        }
        toast("Turn on “LinkDesk notifications”. If it's greyed out, use App info → ⋮ → Allow restricted settings.")
    }

    private fun askBattery() {
        if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) { samsungTips(); return }
        try {
            @Suppress("BatteryLife")
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            try { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) } catch (_: Exception) {}
        }
    }

    /** Samsung closes background apps and restarts phones at night unless told not to. */
    private fun samsungTips() {
        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Keep LinkDesk running")
            .setMessage(
                "On Samsung phones also do these two, so LinkDesk is never closed while you're away:\n\n" +
                    "1. Settings → Battery → Background usage limits → Never sleeping apps → + → LinkDesk.\n" +
                    "2. Settings → Device care → ⋮ → Automation → turn off “Auto restart at set times”.\n\n" +
                    "If the phone does restart, LinkDesk starts at the lock screen and your Mac can unlock it with your PIN."
            )
            .setPositiveButton("Open battery settings") { _, _ ->
                try { startActivity(Intent(Intent.ACTION_POWER_USAGE_SUMMARY)) } catch (_: Exception) {
                    try { startActivity(Intent(Settings.ACTION_SETTINGS)) } catch (_: Exception) {}
                }
            }
            .setNegativeButton("Done", null).show()
    }

    private fun changePin() {
        val input = EditText(this).apply {
            setText(Prefs.pin(this@MainActivity))
            setSelection(text.length)
            setTextColor(TEXT)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        }
        val wrap = LinearLayout(this).apply { setPadding(dp(22), dp(8), dp(22), 0); addView(input, LinearLayout.LayoutParams(-1, -2)) }
        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Change PIN")
            .setMessage("At least 6 characters. Macs you already paired keep working.")
            .setView(wrap)
            .setPositiveButton("Save") { _, _ ->
                val v = input.text.toString().trim()
                if (v.length < 6) toast("PIN must be at least 6 characters")
                else { Prefs.setPin(this, v); pinShown = true; refresh(); toast("PIN changed") }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    // ------------------------------------------------------------------ view helpers

    private fun dp(v: Int) = (v * resources.displayMetrics.density).roundToInt()

    private fun text(s: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
    }

    private fun label(s: String) = text(s.uppercase(), 12f, MUTED).apply { letterSpacing = 0.06f; setPadding(0, 0, 0, dp(4)) }

    private fun card() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = GradientDrawable().apply { setColor(CARD); cornerRadius = dp(20).toFloat(); setStroke(dp(1), LINE) }
        setPadding(dp(18), dp(18), dp(18), dp(18))
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(14) }
    }

    private fun row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }

    private fun space(size: Int, horizontal: Boolean = false) = View(this).apply {
        layoutParams = if (horizontal) LinearLayout.LayoutParams(dp(size), 1) else LinearLayout.LayoutParams(1, dp(size))
    }

    private fun pill(label: String, bg: Int, fg: Int, small: Boolean = false, gradient: Boolean = false) = TextView(this).apply {
        text = label
        setTextColor(fg)
        textSize = if (small) 14f else 16f
        typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
        gravity = Gravity.CENTER
        isClickable = true
        isFocusable = true
        val shape = if (gradient) GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(ACCENT, ACCENT2)) else GradientDrawable().apply { setColor(bg) }
        shape.cornerRadius = dp(12).toFloat()
        background = RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), shape, null)
        if (small) setPadding(dp(14), dp(8), dp(14), dp(8))
        else { setPadding(dp(16), dp(15), dp(16), dp(15)); layoutParams = LinearLayout.LayoutParams(-1, -2) }
    }

    private fun accessRow(title: String, sub: String, action: String, check: () -> Boolean, onClick: () -> Unit): View {
        val chip = TextView(this).apply {
            textSize = 12f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(8) }
        }
        val btn = pill(action, ACCENT, TEXT, small = true).apply { setOnClickListener { onClick() } }
        rows += Triple(chip, btn, check)
        return row().apply {
            setPadding(0, dp(9), 0, dp(9))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                addView(text(title, 15f, TEXT, true))
                addView(text(sub, 12f, MUTED))
            })
            addView(chip)
            addView(btn)
        }
    }

    private fun switchRow(parent: LinearLayout, title: String, sub: String, onChange: (Boolean) -> Unit): Switch {
        val sw = Switch(this).apply { setOnCheckedChangeListener { _, v -> onChange(v) } }
        parent.addView(row().apply {
            setPadding(0, dp(10), 0, dp(4))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                addView(text(title, 15f, TEXT, true))
                addView(text(sub, 12f, MUTED))
            })
            addView(sw)
        })
        return sw
    }

    private fun field(hint: String, value: String, password: Boolean = false) = EditText(this).apply {
        this.hint = hint
        setText(value)
        setTextColor(TEXT)
        setHintTextColor(MUTED)
        textSize = 15f
        isSingleLine = true
        inputType = if (password) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        background = GradientDrawable().apply { setColor(FIELD); cornerRadius = dp(10).toFloat(); setStroke(dp(1), LINE) }
        setPadding(dp(12), dp(10), dp(12), dp(10))
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) }
    }

    private fun copy(s: String) {
        (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("LinkDesk ID", s))
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
