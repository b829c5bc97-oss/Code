package com.linkdesk.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt

class MainActivity : Activity() {

    companion object {
        private const val REQ_CAPTURE = 11
        private const val REQ_NOTIF = 12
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
    }

    private lateinit var pinView: TextView
    private lateinit var ctlChip: TextView
    private lateinit var ctlBtn: TextView
    private lateinit var batChip: TextView
    private lateinit var batBtn: TextView
    private lateinit var shareBtn: TextView
    private lateinit var statusView: TextView
    private var pinShown = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION") run { window.statusBarColor = BG; window.navigationBarColor = BG }
        setContentView(build())
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIF)
    }

    override fun onResume() {
        super.onResume()
        HostService.onStatus = { runOnUiThread { refresh() } }
        refresh()
    }

    override fun onPause() {
        super.onPause()
        HostService.onStatus = null
    }

    // ------------------------------------------------------------------ UI

    private fun build(): View {
        val scroll = ScrollView(this).apply { setBackgroundColor(BG); isFillViewport = true }
        scroll.padForSystemBars()
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(22), dp(20), dp(32))
        }
        scroll.addView(col)

        col.addView(row().apply {
            addView(ImageView(context).apply {
                setImageResource(R.drawable.ic_launcher)
                layoutParams = LinearLayout.LayoutParams(dp(46), dp(46))
            })
            addView(text("LinkDesk", 25f, TEXT, true).apply { setPadding(dp(12), 0, 0, 0) })
        })
        col.addView(text("Use this phone from your Mac — or your Mac from this phone.", 15f, MUTED).apply {
            setPadding(0, dp(8), 0, dp(18))
        })

        // ---- this phone
        val c1 = card(); col.addView(c1)
        c1.addView(label("This phone's ID"))
        c1.addView(text(fmtId(Prefs.deviceId(this)), 30f, TEXT, true).apply {
            letterSpacing = 0.08f
            setOnClickListener { copy(Prefs.deviceId(this@MainActivity)); toast("ID copied") }
        })
        c1.addView(space(12))
        c1.addView(label("PIN"))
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
        c1.addView(pinRow)
        c1.addView(text("Type this ID and PIN in LinkDesk on your Mac to control this phone.", 13f, MUTED).apply {
            setPadding(0, dp(10), 0, 0)
        })

        // ---- let the Mac control this phone
        val c2 = card(); col.addView(c2)
        c2.addView(text("Let your Mac control this phone", 17f, TEXT, true))
        c2.addView(space(12))
        ctlChip = chip()
        ctlBtn = pill("Turn on", ACCENT, TEXT, small = true).apply { setOnClickListener { openAccessibility() } }
        c2.addView(stepRow("1", "Allow control", "Lets your Mac tap and type here", ctlChip, ctlBtn))
        c2.addView(space(10))
        batChip = chip()
        batBtn = pill("Allow", ACCENT, TEXT, small = true).apply { setOnClickListener { askBattery() } }
        c2.addView(stepRow("2", "Keep running", "Stops Android from closing LinkDesk", batChip, batBtn))
        c2.addView(space(16))
        shareBtn = pill("Start sharing this phone", ACCENT, TEXT, gradient = true).apply { setOnClickListener { toggleShare() } }
        c2.addView(shareBtn)
        statusView = text("", 14f, MUTED).apply { setPadding(0, dp(10), 0, 0); gravity = Gravity.CENTER_HORIZONTAL }
        c2.addView(statusView)

        // ---- control the Mac
        val c3 = card(); col.addView(c3)
        c3.addView(text("Control your Mac from this phone", 17f, TEXT, true))
        c3.addView(text("Open LinkDesk on the Mac, then type its ID and PIN here.", 14f, MUTED).apply {
            setPadding(0, dp(6), 0, dp(14))
        })
        c3.addView(pill("Open remote screen", BTN, TEXT).apply {
            setOnClickListener { startActivity(Intent(this@MainActivity, ControllerActivity::class.java)) }
        })

        // ---- connection booster (TURN)
        val c4 = card(); col.addView(c4)
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        c4.addView(text("Connection booster (optional)  ▾", 15f, MUTED).apply {
            setOnClickListener { box.visibility = if (box.visibility == View.GONE) View.VISIBLE else View.GONE }
        })
        box.addView(text("A free relay is already built in. Only add your own TURN server if connections are slow or fail. It is shared automatically with whoever connects with your PIN.", 13f, MUTED).apply {
            setPadding(0, dp(8), 0, dp(8))
        })
        val fUrl = field("turn:server:3478", Prefs.turnUrl(this))
        val fUser = field("Username", Prefs.turnUser(this))
        val fPass = field("Password", Prefs.turnPass(this), password = true)
        box.addView(fUrl); box.addView(fUser); box.addView(fPass)
        box.addView(pill("Save", BTN, TEXT, small = true).apply {
            setOnClickListener {
                Prefs.setTurn(this@MainActivity, fUrl.text.toString(), fUser.text.toString(), fPass.text.toString())
                toast(if (HostService.running) "Saved. Stop and start sharing to use it." else "Saved")
            }
        })
        c4.addView(box)

        col.addView(text("LinkDesk only shares while the “LinkDesk is sharing” notification is showing. Nobody can connect without your PIN.", 12f, MUTED).apply {
            setPadding(dp(4), dp(4), dp(4), 0)
        })
        return scroll
    }

    private fun refresh() {
        val pin = Prefs.pin(this)
        pinView.text = if (pinShown) pin else "•".repeat(pin.length.coerceAtMost(8))
        val ctlOn = ControlService.isEnabled(this)
        setChip(ctlChip, ctlOn)
        ctlBtn.visibility = if (ctlOn) View.GONE else View.VISIBLE
        val batOk = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        setChip(batChip, batOk)
        batBtn.visibility = if (batOk) View.GONE else View.VISIBLE
        val running = HostService.running
        shareBtn.text = if (running) "Stop sharing" else "Start sharing this phone"
        val who = HostService.connectedTo
        statusView.text = when {
            who != null -> "● Being controlled by $who"
            running -> "● ${HostService.status}"
            else -> "Sharing is off"
        }
        statusView.setTextColor(if (who != null) OK else if (running) ACCENT else MUTED)
    }

    // ------------------------------------------------------------------ actions

    private fun toggleShare() {
        if (HostService.running) {
            stopService(Intent(this, HostService::class.java))
            statusView.postDelayed({ refresh() }, 400)
            return
        }
        if (!ControlService.isEnabled(this)) toast("Tip: also turn on “Allow control” so your Mac can tap and type.")
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val intent = if (Build.VERSION.SDK_INT >= 34) {
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        } else mpm.createScreenCaptureIntent()
        try { startActivityForResult(intent, REQ_CAPTURE) } catch (e: Exception) { toast("Screen sharing is not available on this phone") }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_CAPTURE) {
            if (resultCode == RESULT_OK && data != null) {
                startForegroundService(Intent(this, HostService::class.java).putExtra(HostService.EXTRA_DATA, data))
                statusView.postDelayed({ refresh() }, 500)
            } else toast("Sharing was not started")
        }
    }

    private fun openAccessibility() {
        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Allow control")
            .setMessage(
                "On the next screen:\n\n" +
                    "1. Tap “LinkDesk remote control” (it may be under “Downloaded apps” or “Installed apps”).\n" +
                    "2. Turn it on and tap Allow.\n\n" +
                    "If it is greyed out or says “Restricted setting”: tap “Open App info” below, tap ⋮ at the top right, choose “Allow restricted settings”, then try again."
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

    private fun askBattery() {
        try {
            @Suppress("BatteryLife")
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            try { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) } catch (_: Exception) {}
        }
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
            .setMessage("At least 6 characters. A longer password is safer.")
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
        background = GradientDrawable().apply { setColor(CARD); cornerRadius = dp(18).toFloat(); setStroke(dp(1), LINE) }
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

    private fun chip() = TextView(this).apply {
        textSize = 12f
        typeface = Typeface.DEFAULT_BOLD
        setPadding(dp(10), dp(4), dp(10), dp(4))
        layoutParams = LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(8) }
    }

    private fun setChip(v: TextView, on: Boolean) {
        v.text = if (on) "On ✓" else "Off"
        v.setTextColor(if (on) OK else WARN)
        v.background = GradientDrawable().apply { setColor(if (on) 0x222FD18B else 0x22FFB547); cornerRadius = dp(10).toFloat() }
    }

    private fun stepRow(num: String, title: String, sub: String, chip: TextView, btn: TextView) = row().apply {
        addView(text(num, 14f, TEXT, true).apply {
            gravity = Gravity.CENTER
            background = GradientDrawable().apply { setColor(BTN); cornerRadius = dp(14).toFloat() }
            layoutParams = LinearLayout.LayoutParams(dp(28), dp(28)).apply { marginEnd = dp(12) }
        })
        addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
            addView(text(title, 15f, TEXT, true))
            addView(text(sub, 12f, MUTED))
        })
        addView(chip)
        addView(btn)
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
