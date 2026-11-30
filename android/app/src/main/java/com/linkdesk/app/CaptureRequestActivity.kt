package com.linkdesk.app

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle

/** Invisible screen that shows Android's "share your screen?" prompt and hands the answer to HostService. */
class CaptureRequestActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        if (savedInstanceState != null) return
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val intent = if (Build.VERSION.SDK_INT >= 34) {
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        } else mpm.createScreenCaptureIntent()
        try {
            @Suppress("DEPRECATION") startActivityForResult(intent, 1)
        } catch (e: Exception) {
            denied()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode == RESULT_OK && data != null) {
            startForegroundService(Intent(this, HostService::class.java).putExtra(HostService.EXTRA_DATA, data))
            finish()
        } else denied()
    }

    private fun denied() {
        try { startService(Intent(this, HostService::class.java).setAction(HostService.ACTION_CAPTURE_DENIED)) } catch (_: Exception) {}
        finish()
    }
}
