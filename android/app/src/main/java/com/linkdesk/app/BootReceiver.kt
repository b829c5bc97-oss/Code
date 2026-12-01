package com.linkdesk.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Starts LinkDesk when the phone turns on — already at the lock screen right after a restart
 * (before the first unlock), so a paired Mac can reach the phone and type its PIN.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!Prefs.alwaysOn(context)) return
        when (intent.action) {
            Intent.ACTION_LOCKED_BOOT_COMPLETED, Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON" -> {
                Keeper.scheduleWatchdog(context)
                Keeper.ensureAccessibility(context)
                try { HostService.start(context) } catch (_: Exception) {}
            }
        }
    }
}
