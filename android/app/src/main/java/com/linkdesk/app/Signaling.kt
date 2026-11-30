package com.linkdesk.app

import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Talks to a PeerJS signalling server, used purely as a relay for our own small JSON messages.
 * All listener callbacks arrive on the main thread. Reconnects automatically.
 */
class Signaling(
    private val myId: String,
    private val token: String,
    private val listener: Listener
) {
    interface Listener {
        fun onSignalOpen()
        fun onSignalDown(reason: String)
        fun onSignal(type: String, src: String, payload: JSONObject)
    }

    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .connectTimeout(15, TimeUnit.SECONDS)
        .build()
    private val main = Handler(Looper.getMainLooper())
    private var ws: WebSocket? = null
    private var closed = false
    private var attempt = 0
    var isOpen = false
        private set

    private val heartbeat = object : Runnable {
        override fun run() {
            ws?.send("{\"type\":\"HEARTBEAT\"}")
            main.postDelayed(this, 5000)
        }
    }

    fun connect() {
        if (closed) return
        val url = "wss://${Config.SIG_HOST}/peerjs?key=${Config.SIG_KEY}&id=$myId&token=$token&version=1.5.4"
        val socket = client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                main.post { if (webSocket === ws) handle(text) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.w(TAG, "signalling failure: ${t.message}")
                main.post { if (webSocket === ws) dropped(t.message ?: "network") }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                main.post { if (webSocket === ws) dropped("closed") }
            }
        })
        ws = socket
        main.removeCallbacks(heartbeat)
        main.postDelayed(heartbeat, 5000)
    }

    private fun handle(text: String) {
        val m = try { JSONObject(text) } catch (_: Exception) { return }
        when (val type = m.optString("type")) {
            "OPEN" -> { attempt = 0; isOpen = true; listener.onSignalOpen() }
            "ID-TAKEN" -> { Log.w(TAG, "ID taken, retrying"); ws?.cancel(); dropped("id-taken") }
            "ERROR", "INVALID-KEY" -> Log.w(TAG, "signalling error: $text")
            "OFFER", "ANSWER", "CANDIDATE", "LEAVE", "EXPIRE" -> {
                val payload = m.optJSONObject("payload") ?: JSONObject()
                val ld = payload.optJSONObject("ld")
                if (ld != null) listener.onSignal(ld.optString("t"), m.optString("src"), ld.optJSONObject("p") ?: JSONObject())
                else listener.onSignal(type, m.optString("src"), payload)
            }
        }
    }

    private fun dropped(reason: String) {
        isOpen = false
        ws = null
        main.removeCallbacks(heartbeat)
        if (closed) return
        listener.onSignalDown(reason)
        val delay = (minOf(30, 1 shl minOf(attempt, 5)) * 1000L)
        attempt++
        main.postDelayed({ connect() }, delay)
    }

    /**
     * The public server only relays messages shaped like PeerJS's own, so every LinkDesk
     * message travels inside a PeerJS-style CANDIDATE message, in the extra field "ld".
     */
    fun send(type: String, dst: String, payload: JSONObject) {
        val cand = JSONObject()
            .put("candidate", "candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host")
            .put("sdpMid", "0").put("sdpMLineIndex", 0)
        val wrapped = JSONObject()
            .put("type", "data").put("connectionId", "dc_linkdesk").put("candidate", cand)
            .put("ld", JSONObject().put("t", type).put("p", payload))
        val ok = ws?.send(JSONObject().put("type", "CANDIDATE").put("dst", dst).put("payload", wrapped).toString()) ?: false
        if (!ok) Log.w(TAG, "signal send failed ($type)")
    }

    fun close() {
        closed = true
        main.removeCallbacks(heartbeat)
        ws?.close(1000, "bye")
        ws = null
        client.dispatcher.executorService.shutdown()
    }
}
