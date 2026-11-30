package com.linkdesk.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts LinkDesk (link mode) when the phone turns on, if "Start automatically" is on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!Prefs.alwaysOn(context)) return
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, "android.intent.action.QUICKBOOT_POWERON" ->
                try { HostService.start(context) } catch (_: Exception) {}
        }
    }
}
