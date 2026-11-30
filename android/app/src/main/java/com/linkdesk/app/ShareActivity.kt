package com.linkdesk.app

import android.app.Activity
import android.content.Intent
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/** "Share → LinkDesk": sends files or text from any app to the connected Mac. */
class ShareActivity : Activity() {

    private lateinit var label: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val d = resources.displayMetrics.density
        label = TextView(this).apply {
            textSize = 16f
            setTextColor(0xFFEEF1F7.toInt())
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            text = "Sending to your Mac…"
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            val p = (24 * d).toInt()
            setPadding(p, p, p, p)
            background = GradientDrawable().apply { setColor(0xFF151923.toInt()); cornerRadius = 20 * d }
            addView(label)
        }
        setContentView(box)

        val svc = HostService.instance
        if (svc == null || !svc.isLinked()) {
            done("Your Mac isn't connected. Open LinkDesk on your Mac (and on this phone) first.")
            return
        }
        val uris = ArrayList<Uri>()
        if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            val list: List<Uri>? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
            list?.let { uris.addAll(it) }
        } else {
            val one: Uri? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            one?.let { uris.add(it) }
        }
        if (uris.isEmpty()) {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            if (text.isNullOrBlank()) { done("Nothing to send."); return }
            done(if (svc.sendTextToMac(text)) "Copied to your Mac's clipboard" else "Your Mac isn't connected.")
            return
        }
        svc.sendFiles(this, uris) { idx, pct, finished, ok ->
            runOnUiThread {
                if (finished) done(if (ok) (if (uris.size == 1) "Sent to your Mac ✓" else "${uris.size} files sent to your Mac ✓") else "Sending stopped — is your Mac still connected?")
                else label.text = if (uris.size == 1) "Sending to your Mac… $pct%" else "Sending ${idx + 1} of ${uris.size}… $pct%"
            }
        }
    }

    private fun done(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
        finish()
    }
}
