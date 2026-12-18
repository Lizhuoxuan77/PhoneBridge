package dev.phonebridge.service

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityNodeInfo
import dev.phonebridge.protocol.ControlCommand
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.jsonObjectOf
import dev.phonebridge.transport.lan.ControlProvider
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Executes validated /v1/control commands through the user-enabled accessibility service. */
object AndroidControlProvider : ControlProvider {
    private val controlLock = Any()

    override fun perform(command: ControlCommand) = synchronized(controlLock) {
        val service = ScreenAccessibilityService.connected() ?: throw ProtocolError(
            403,
            "control_disabled",
            "PhoneBridge accessibility service is not connected",
        )
        when (command.action) {
            "tap", "long_press", "swipe" -> performGesture(service, command)
            "key" -> performKey(service, command.key!!)
            "set_text" -> setFocusedText(service, command.text!!)
            else -> throw ProtocolError(400, "bad_request", "unsupported control action")
        }
        jsonObjectOf(
            "ok" to true,
            "action" to command.action,
            "performedAtMs" to System.currentTimeMillis(),
            "uiEventCount" to ScreenAccessibilityService.uiEventCountSnapshot(),
        )
    }

    private fun performGesture(service: AccessibilityService, command: ControlCommand) {
        val path = Path().apply { moveTo(command.x, command.y) }
        if (command.action == "swipe") path.lineTo(command.x2, command.y2)
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, command.durationMs))
            .build()
        val done = CountDownLatch(1)
        var callbackError: String? = null
        var accepted = false
        val main = Handler(Looper.getMainLooper())
        main.post {
            try {
                accepted = service.dispatchGesture(
                    gesture,
                    object : AccessibilityService.GestureResultCallback() {
                        override fun onCompleted(gestureDescription: GestureDescription?) {
                            done.countDown()
                        }

                        override fun onCancelled(gestureDescription: GestureDescription?) {
                            callbackError = "gesture was cancelled by Android (another gesture or display change)"
                            done.countDown()
                        }
                    },
                    main,
                )
                if (!accepted) {
                    callbackError = "Android rejected the gesture"
                    done.countDown()
                }
            } catch (e: Exception) {
                callbackError = e.message ?: e.javaClass.simpleName
                done.countDown()
            }
        }
        val timeout = command.durationMs + 4_000L
        if (!done.await(timeout, TimeUnit.MILLISECONDS)) {
            throw ProtocolError(504, "control_timeout", "gesture did not complete within $timeout" + "ms")
        }
        callbackError?.let { throw ProtocolError(409, "control_failed", it) }
    }

    private fun performKey(service: AccessibilityService, key: String) {
        val action = when (key) {
            "back" -> AccessibilityService.GLOBAL_ACTION_BACK
            "home" -> AccessibilityService.GLOBAL_ACTION_HOME
            "recents" -> AccessibilityService.GLOBAL_ACTION_RECENTS
            "notifications" -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
            "quick_settings" -> AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS
            else -> throw ProtocolError(400, "bad_request", "unsupported key: $key")
        }
        var ok = false
        runOnMainAndWait {
            ok = service.performGlobalAction(action)
        }
        if (!ok) throw ProtocolError(409, "control_failed", "Android rejected global action: $key")
    }

    private fun setFocusedText(service: AccessibilityService, text: String) {
        var found = false
        var ok = false
        runOnMainAndWait {
            val root = service.rootInActiveWindow
            val focus = root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
            if (focus != null && focus.isEditable) {
                found = true
                val args = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
                }
                ok = focus.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            }
        }
        if (!found) {
            throw ProtocolError(409, "no_focused_input", "focus an editable text field on the phone before set_text")
        }
        if (!ok) throw ProtocolError(409, "control_failed", "the focused input rejected ACTION_SET_TEXT")
    }

    private fun runOnMainAndWait(block: () -> Unit) {
        val done = CountDownLatch(1)
        var failure: Exception? = null
        Handler(Looper.getMainLooper()).post {
            try {
                block()
            } catch (e: Exception) {
                failure = e
            } finally {
                done.countDown()
            }
        }
        if (!done.await(3_000L, TimeUnit.MILLISECONDS)) {
            throw ProtocolError(504, "control_timeout", "accessibility action timed out")
        }
        failure?.let { throw ProtocolError(409, "control_failed", it.message ?: it.javaClass.simpleName) }
    }
}
