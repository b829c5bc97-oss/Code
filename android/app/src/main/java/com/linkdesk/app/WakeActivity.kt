package com.linkdesk.app

import android.app.Activity
import android.app.KeyguardManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager

/**
 * Invisible screen used when the Mac asks to unlock the phone without Pro mode:
 * turns the screen on and brings up the PIN pad, then closes itself.
 */
class WakeActivity : Activity() {
    private val h = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val km = getSystemService(KeyguardManager::class.java)
        if (intent.getBooleanExtra("dismiss", false) && km != null && km.isKeyguardLocked) {
            try {
                km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                    override fun onDismissSucceeded() { finish() }
                    override fun onDismissCancelled() { finish() }
                    override fun onDismissError() { finish() }
                })
            } catch (_: Throwable) {}
        }
        h.postDelayed({ if (!isFinishing) finish() }, 15000)
    }

    override fun onDestroy() {
        h.removeCallbacksAndMessages(null)
        super.onDestroy()
    }
}
