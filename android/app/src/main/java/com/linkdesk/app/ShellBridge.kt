package com.linkdesk.app

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import rikka.shizuku.Shizuku
import java.util.concurrent.CopyOnWriteArrayList

/** Connects LinkDesk to its Pro mode helper ([ShellService]) through the Shizuku app. */
object ShellBridge {
    const val SHIZUKU_PKG = "moe.shizuku.privileged.api"
    private const val REQ = 4242

    enum class State { NOT_INSTALLED, NOT_RUNNING, NO_PERMISSION, CONNECTING, READY }

    @Volatile var service: IShellService? = null
        private set

    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    private val main = Handler(Looper.getMainLooper())
    private var app: Context? = null
    private var inited = false
    @Volatile private var binding = false

    fun init(ctx: Context) {
        if (inited) return
        inited = true
        app = ctx.applicationContext
        try {
            Shizuku.addBinderReceivedListenerSticky { tryBind() }
            Shizuku.addBinderDeadListener { service = null; binding = false; notifyAll() }
            Shizuku.addRequestPermissionResultListener { code, result ->
                if (code == REQ && result == PackageManager.PERMISSION_GRANTED) tryBind()
                notifyAll()
            }
        } catch (t: Throwable) { Log.w(TAG, "shizuku init", t) }
    }

    fun addListener(l: () -> Unit) { listeners.add(l) }
    fun removeListener(l: () -> Unit) { listeners.remove(l) }
    private fun notifyAll() = main.post { listeners.forEach { try { it() } catch (_: Throwable) {} } }

    fun installed(ctx: Context): Boolean = running() ||
        try { ctx.packageManager.getPackageInfo(SHIZUKU_PKG, 0); true } catch (_: Exception) { false }

    fun running(): Boolean = try { Shizuku.pingBinder() } catch (_: Throwable) { false }

    fun permitted(): Boolean = try {
        running() && !Shizuku.isPreV11() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
    } catch (_: Throwable) { false }

    fun state(ctx: Context): State = when {
        service != null -> State.READY
        !installed(ctx) -> State.NOT_INSTALLED
        !running() -> State.NOT_RUNNING
        !permitted() -> State.NO_PERMISSION
        else -> State.CONNECTING
    }

    fun requestPermission() {
        try { if (running()) Shizuku.requestPermission(REQ) } catch (t: Throwable) { Log.w(TAG, "shizuku permission", t) }
    }

    private fun versionCode(ctx: Context): Int = try {
        val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode.toInt() else @Suppress("DEPRECATION") pi.versionCode
    } catch (_: Exception) { 1 }

    private val conn = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            binding = false
            if (binder != null && binder.pingBinder()) service = IShellService.Stub.asInterface(binder)
            notifyAll()
        }
        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            binding = false
            notifyAll()
        }
    }

    fun tryBind() {
        val ctx = app ?: return
        if (service != null || binding || !permitted()) { notifyAll(); return }
        binding = true
        try {
            val args = Shizuku.UserServiceArgs(ComponentName(ctx.packageName, ShellService::class.java.name))
                .daemon(false)
                .processNameSuffix("shell")
                .debuggable(false)
                .version(versionCode(ctx))
            Shizuku.bindUserService(args, conn)
        } catch (t: Throwable) {
            Log.w(TAG, "shizuku bind", t)
            binding = false
        }
        notifyAll()
    }
}
