package com.linkdesk.app

import android.Manifest
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Log

/**
 * Keeps LinkDesk alive on the phone without anyone opening it:
 *  - a watchdog alarm restarts the service if Android (or Samsung) closed it
 *  - once Pro mode has run, LinkDesk holds "write secure settings", so it can switch its own
 *    Control (accessibility) back on if the phone turned it off
 *  - Pro mode grants everything else once: battery exemption, notification access, calls &
 *    contacts, background start and screen capture without the prompt
 */
object Keeper {
    private const val WATCHDOG_MS = 15 * 60_000L

    fun scheduleWatchdog(ctx: Context) {
        try {
            val am = ctx.getSystemService(AlarmManager::class.java) ?: return
            val pi = PendingIntent.getBroadcast(
                ctx, 41, Intent(ctx, WatchdogReceiver::class.java),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + WATCHDOG_MS, WATCHDOG_MS, pi)
        } catch (t: Throwable) { Log.w(TAG, "watchdog", t) }
    }

    fun canWriteSecure(ctx: Context) =
        ctx.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

    /** Switches LinkDesk's Control back on if it was turned off. Needs "write secure settings" (granted by Pro mode). */
    fun ensureAccessibility(ctx: Context): Boolean {
        if (ControlService.isEnabled(ctx)) return true
        if (!canWriteSecure(ctx)) return false
        return try {
            val me = ComponentName(ctx, ControlService::class.java).flattenToString()
            val cr = ctx.contentResolver
            val cur = Settings.Secure.getString(cr, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: ""
            val list = cur.split(':').filter { it.isNotBlank() && it != me } + me
            Settings.Secure.putString(cr, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, list.joinToString(":"))
            Settings.Secure.putInt(cr, Settings.Secure.ACCESSIBILITY_ENABLED, 1)
            true
        } catch (t: Throwable) { Log.w(TAG, "enable control", t); false }
    }

    /** One-time grants done with Pro mode's shell rights. Safe to run again; each line is independent. */
    fun shellSetup(ctx: Context, svc: IShellService): Int {
        val pkg = ctx.packageName
        val perms = mutableListOf(
            Manifest.permission.READ_PHONE_STATE, Manifest.permission.CALL_PHONE,
            Manifest.permission.ANSWER_PHONE_CALLS, Manifest.permission.READ_CONTACTS
        )
        if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
        val cmds = mutableListOf(
            "pm grant $pkg android.permission.WRITE_SECURE_SETTINGS",
            "cmd deviceidle whitelist +$pkg",
            "cmd appops set $pkg RUN_IN_BACKGROUND allow",
            "cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow",
            "cmd appops set $pkg SYSTEM_ALERT_WINDOW allow",
            "cmd appops set $pkg PROJECT_MEDIA allow",
            "cmd notification allow_listener $pkg/$pkg.NotifService",
            "am set-standby-bucket $pkg active",
            // lets the start-on-boot version of Shizuku turn wireless debugging on by itself after a restart
            "pm grant ${ShellBridge.SHIZUKU_PKG} android.permission.WRITE_SECURE_SETTINGS"
        )
        perms.forEach { cmds += "pm grant $pkg $it" }
        var ok = 0
        for (c in cmds) {
            try { val out = svc.exec("$c 2>&1"); if (!out.contains("rror") && !out.contains("xception")) ok++ } catch (_: Throwable) {}
        }
        ensureAccessibility(ctx)
        return ok
    }
}

/** Every ~15 minutes: make sure LinkDesk is still running and its Control is still on. */
class WatchdogReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!Prefs.alwaysOn(context)) return
        Keeper.ensureAccessibility(context)
        if (!HostService.running) try { HostService.start(context) } catch (t: Throwable) { Log.w(TAG, "watchdog start", t) }
    }
}
