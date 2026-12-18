package dev.phonebridge.service

import android.accessibilityservice.AccessibilityService
import android.content.ComponentName
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.phonebridge.protocol.JsonArray
import dev.phonebridge.protocol.JsonObject
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.jsonArray
import dev.phonebridge.protocol.jsonObject
import dev.phonebridge.transport.lan.ScreenProvider
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit

/**
 * 界面快照无障碍服务（协议 §6.16 `GET /v1/screen`）：
 *  - 通过无障碍窗口树读取当前界面（前台应用、窗口列表、可交互/带文字节点及其屏幕坐标）；
 *  - Android 11+ 通过 AccessibilityService.takeScreenshot 截屏（无需 MediaProjection 授权弹窗）；
 *  - 本类只采集只读快照；点击/输入由 AndroidControlProvider 在独立授权后执行。
 *
 * 机主必须先在系统设置里启用本服务（App「设置 → 界面快照（无障碍）」一键跳转），
 * 否则 `/v1/info` 的 capabilities.screen=false，`/v1/screen` 返回 403 screen_disabled。
 */
class ScreenAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        lastPackage = null
        lastClass = null
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val type = event.eventType
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
            type == AccessibilityEvent.TYPE_WINDOWS_CHANGED ||
            type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
        ) {
            uiEventCount += 1L
            lastUiEventAtMs = System.currentTimeMillis()
            lastUiEventType = when (type) {
                AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> "TYPE_WINDOW_STATE_CHANGED"
                AccessibilityEvent.TYPE_WINDOWS_CHANGED -> "TYPE_WINDOWS_CHANGED"
                else -> "TYPE_WINDOW_CONTENT_CHANGED"
            }
        }
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
            type == AccessibilityEvent.TYPE_WINDOWS_CHANGED
        ) {
            val pkg = event.packageName?.toString()
            val cls = event.className?.toString()
            if (!pkg.isNullOrEmpty()) {
                lastPackage = pkg
                if (!cls.isNullOrEmpty()) lastClass = cls
            }
        }
    }

    override fun onInterrupt() {
        // Snapshot-only service: no action feedback.
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    private class TreeResult(
        val windows: JsonArray,
        val nodes: JsonArray,
        val nodeCount: Int,
        val truncated: Boolean,
        val primaryPackage: String?,
        val primaryTitle: String?,
        val error: String?,
    )

    companion object {
        @Volatile
        private var instance: ScreenAccessibilityService? = null

        @Volatile
        private var lastPackage: String? = null

        @Volatile
        private var lastClass: String? = null

        /** 无障碍 UI 事件累计（状态/窗口/内容变化），供 /v1/screen 的 uiEvents 与 /v1/control 的 uiEventCount 判断界面有无动静。 */
        @Volatile
        private var uiEventCount: Long = 0L

        @Volatile
        private var lastUiEventAtMs: Long = 0L

        @Volatile
        private var lastUiEventType: String? = null

        private const val MAX_SCREENSHOT_BYTES = 300_000
        private const val TREE_TIMEOUT_MS = 2_500L
        private const val SHOT_TIMEOUT_MS = 4_500L
        private const val MAX_TRAVERSED_NODES = 4_000

        /** 当前累计的无障碍 UI 事件计数（供 /v1/control 响应比对）。 */
        fun uiEventCountSnapshot(): Long = uiEventCount

        /** 累计计数 + 最近一次事件时间/类型；未收到过事件时只有 count=0。 */
        private fun uiEventsJson(): JsonObject {
            val count = uiEventCount
            val out = jsonObject().put("count", count)
            if (count > 0L) {
                out.put("lastAtMs", lastUiEventAtMs)
                lastUiEventType?.takeIf { it.isNotEmpty() }?.let { out.put("lastType", it) }
            }
            return out
        }

        /** 无障碍服务进程存活且已连接（可立即提供快照）。 */
        fun connected(): ScreenAccessibilityService? = instance

        fun isAvailable(): Boolean = instance != null

        /** 系统设置里是否已启用本无障碍服务（用于 App 设置页显示状态）。 */
        fun isEnabled(context: Context): Boolean {
            val am = context.getSystemService(Context.ACCESSIBILITY_SERVICE) as? AccessibilityManager ?: return false
            if (!am.isEnabled) return false
            val expected = ComponentName(context.applicationContext, ScreenAccessibilityService::class.java)
            val enabled = am.getEnabledAccessibilityServiceList(-1)
            return enabled.any { info ->
                val si = info.resolveInfo?.serviceInfo
                si != null && si.packageName == expected.packageName && si.name == expected.className
            }
        }
    }

    private fun captureTree(maxNodes: Int): TreeResult {
        val windowsArr = jsonArray()
        val nodesArr = jsonArray()
        val state = intArrayOf(0, 0, 0) // [meaningful total, emitted, traversed]
        val truncated = booleanArrayOf(false)
        var primaryPackage: String? = null
        var primaryTitle: String? = null
        var error: String? = null

        val done = CountDownLatch(1)
        val handler = Handler(Looper.getMainLooper())
        val posted = handler.post {
            try {
                val infos = getWindows()
                var primary: AccessibilityWindowInfo? = null
                for (w in infos) {
                    if (w.isActive || w.isFocused) {
                        primary = w
                        break
                    }
                }
                if (primary == null) primary = infos.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
                if (primary == null) primary = infos.firstOrNull()

                for (w in infos) {
                    val root = w.root
                    val bounds = Rect()
                    w.getBoundsInScreen(bounds)
                    val win = jsonObject()
                        .put("id", w.id)
                        .put("type", windowTypeName(w.type))
                    root?.packageName?.toString()?.takeIf { it.isNotEmpty() }?.let { win.put("packageName", it) }
                    w.title?.toString()?.takeIf { it.isNotEmpty() }?.let { win.put("title", it) }
                    win.put("bounds", boundsJson(bounds))
                    if (w.isFocused) win.put("focused", true)
                    if (w.isActive) win.put("active", true)
                    windowsArr.add(win)

                    if (root != null) {
                        visit(root, null, 0, nodesArr, maxNodes, state, truncated)
                    }
                }

                val activeRoot = primary?.root ?: rootInActiveWindow
                primaryPackage = activeRoot?.packageName?.toString() ?: lastPackage
                val winTitle = primary?.title?.toString()
                primaryTitle = winTitle?.takeIf { it.isNotEmpty() } ?: appLabel(primaryPackage)
            } catch (e: Exception) {
                error = "tree_error: ${e.javaClass.simpleName}: ${e.message}"
            } finally {
                done.countDown()
            }
        }
        if (!posted) {
            return TreeResult(windowsArr, nodesArr, 0, false, null, null, "tree_post_failed")
        }
        if (!done.await(TREE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            return TreeResult(windowsArr, nodesArr, 0, false, null, null, "tree_timeout")
        }
        return TreeResult(
            windowsArr,
            nodesArr,
            state[0],
            truncated[0],
            primaryPackage,
            primaryTitle,
            error,
        )
    }

    private fun visit(
        node: AccessibilityNodeInfo,
        parentId: Int?,
        depth: Int,
        nodesArr: JsonArray,
        maxNodes: Int,
        state: IntArray,
        truncated: BooleanArray,
    ) {
        if (state[2] >= MAX_TRAVERSED_NODES) {
            truncated[0] = true
            return
        }
        state[2]++
        if (!node.isVisibleToUser) return

        val text = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        val hint = node.hintText?.toString()?.trim().orEmpty()
        val clickable = node.isClickable
        val longClickable = node.isLongClickable
        val editable = node.isEditable
        val checkable = node.isCheckable
        val scrollable = node.isScrollable
        val focused = node.isFocused
        val selected = node.isSelected
        val meaningful = text.isNotEmpty() || desc.isNotEmpty() || hint.isNotEmpty() ||
            clickable || longClickable || editable || checkable || scrollable || focused || selected

        val rect = Rect()
        node.getBoundsInScreen(rect)
        val hasBounds = !rect.isEmpty

        var childParentId = parentId
        if (meaningful && hasBounds) {
            state[0]++
            if (state[1] < maxNodes) {
                val id = state[1]
                val item = jsonObject()
                    .put("id", id)
                    .put("parent", parentId)
                    .put("depth", depth)
                if (text.isNotEmpty()) item.put("text", clip(text))
                if (desc.isNotEmpty()) item.put("desc", clip(desc))
                if (hint.isNotEmpty()) item.put("hint", clip(hint))
                node.viewIdResourceName?.takeIf { it.isNotEmpty() }?.let { item.put("viewId", it) }
                node.className?.toString()?.takeIf { it.isNotEmpty() }?.let { item.put("cls", it) }
                node.packageName?.toString()?.takeIf { it.isNotEmpty() }?.let { item.put("pkg", it) }
                item.put("bounds", boundsJson(rect))
                if (clickable) item.put("clickable", true)
                if (longClickable) item.put("longClickable", true)
                if (editable) item.put("editable", true)
                if (checkable) item.put("checkable", true)
                if (node.isChecked) item.put("checked", true)
                if (selected) item.put("selected", true)
                if (!node.isEnabled) item.put("enabled", false)
                if (focused) item.put("focused", true)
                if (scrollable) item.put("scrollable", true)
                item.put("visible", true)
                nodesArr.add(item)
                state[1]++
                childParentId = id
            } else {
                truncated[0] = true
            }
        }

        val count = node.childCount
        for (i in 0 until count) {
            if (state[2] >= MAX_TRAVERSED_NODES) {
                truncated[0] = true
                break
            }
            val child = try {
                node.getChild(i)
            } catch (e: Exception) {
                null
            } ?: continue
            visit(child, childParentId, depth + 1, nodesArr, maxNodes, state, truncated)
        }
    }

    private fun boundsJson(r: Rect): JsonArray = jsonArray().add(r.left).add(r.top).add(r.right).add(r.bottom)

    private fun clip(s: String): String = if (s.length > 500) s.substring(0, 497) + "…" else s

    private fun windowTypeName(type: Int): String = when (type) {
        AccessibilityWindowInfo.TYPE_APPLICATION -> "application"
        AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "input_method"
        AccessibilityWindowInfo.TYPE_SYSTEM -> "system"
        AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY -> "accessibility_overlay"
        5 -> "split_screen_divider"
        else -> "type_$type"
    }

    private fun appLabel(pkg: String?): String? {
        if (pkg.isNullOrEmpty()) return null
        return try {
            val pm = packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (e: Exception) {
            null
        }
    }

    private class Shot(val bytes: ByteArray, val width: Int, val height: Int, val error: String?)

    private fun captureScreenshotBitmap(): Pair<Bitmap?, String?> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return null to "screenshot_requires_android_11"
        }
        val done = CountDownLatch(1)
        var bitmap: Bitmap? = null
        var error: String? = null
        val direct = Executor { command -> command.run() }
        Handler(Looper.getMainLooper()).post {
            try {
                takeScreenshot(
                    Display.DEFAULT_DISPLAY,
                    direct,
                    object : TakeScreenshotCallback {
                        override fun onSuccess(screenshot: ScreenshotResult) {
                            try {
                                val hb = screenshot.hardwareBuffer
                                val wrapped = Bitmap.wrapHardwareBuffer(hb, screenshot.colorSpace)
                                bitmap = wrapped?.copy(Bitmap.Config.ARGB_8888, false)
                                hb.close()
                            } catch (e: Exception) {
                                error = "screenshot_decode_failed: ${e.javaClass.simpleName}"
                            } finally {
                                done.countDown()
                            }
                        }

                        override fun onFailure(errorCode: Int) {
                            error = "screenshot_failed_$errorCode"
                            done.countDown()
                        }
                    },
                )
            } catch (e: Exception) {
                error = "screenshot_error: ${e.javaClass.simpleName}: ${e.message}"
                done.countDown()
            }
        }
        if (!done.await(SHOT_TIMEOUT_MS, TimeUnit.MILLISECONDS)) return null to "screenshot_timeout"
        val bmp = bitmap ?: return null to (error ?: "screenshot_unavailable")
        return bmp to null
    }

    private fun encodeScreenshot(src: Bitmap, maxEdge: Int): Shot {
        var bmp = src
        try {
            val longest = maxOf(bmp.width, bmp.height)
            if (longest > maxEdge) {
                val scale = maxEdge.toFloat() / longest.toFloat()
                val w = maxOf(1, Math.round(bmp.width * scale))
                val h = maxOf(1, Math.round(bmp.height * scale))
                val scaled = Bitmap.createScaledBitmap(bmp, w, h, true)
                if (scaled !== bmp) {
                    bmp.recycle()
                    bmp = scaled
                }
            }
            var quality = 85
            var bytes: ByteArray
            while (true) {
                val out = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, quality, out)
                bytes = out.toByteArray()
                if (bytes.size <= MAX_SCREENSHOT_BYTES || quality <= 40 || maxOf(bmp.width, bmp.height) <= 360) break
                quality -= 12
            }
            return Shot(bytes, bmp.width, bmp.height, null)
        } catch (e: Exception) {
            return Shot(ByteArray(0), 0, 0, "screenshot_encode_failed: ${e.javaClass.simpleName}")
        } finally {
            if (!bmp.isRecycled) bmp.recycle()
        }
    }

    private val captureLock = Any()

    /** Called by [AndroidScreenProvider] from an HTTP worker thread. */
    fun captureSnapshot(includeImage: Boolean, maxEdge: Int, maxNodes: Int): JsonObject {
        synchronized(captureLock) {
            val startedAt = System.currentTimeMillis()
            val uiEvents = uiEventsJson()
            val errors = jsonArray()
            val tree = captureTree(maxNodes)
            tree.error?.let { errors.add(it) }

            var shotJson: Any? = null
            if (includeImage) {
                val (bmp, shotErr) = captureScreenshotBitmap()
                if (bmp == null) {
                    shotErr?.let { errors.add(it) }
                } else {
                    val shot = encodeScreenshot(bmp, maxEdge)
                    if (shot.error != null) {
                        errors.add(shot.error)
                    } else {
                        val encoded = Base64.encodeToString(shot.bytes, Base64.NO_WRAP)
                        shotJson = jsonObject()
                            .put("mime", "image/jpeg")
                            .put("width", shot.width)
                            .put("height", shot.height)
                            .put("bytes", shot.bytes.size)
                            .put("data", encoded)
                    }
                }
            }

            val dm = resources.displayMetrics
            val width = dm.widthPixels
            val height = dm.heightPixels
            val out = jsonObject()
                .put("capturedAtMs", startedAt)
                .put("platform", "android")
                .put("width", width)
                .put("height", height)
                .put("orientation", if (height >= width) "portrait" else "landscape")
                .put("density", dm.density.toDouble())
            lastPackage?.takeIf { it.isNotEmpty() }?.let { out.put("packageName", it) }
            tree.primaryPackage?.takeIf { it.isNotEmpty() }?.let { out.put("packageName", it) }
            lastClass?.takeIf { it.isNotEmpty() }?.let { out.put("activity", it) }
            tree.primaryTitle?.takeIf { it.isNotEmpty() }?.let { out.put("title", it) }
            out.put("windows", tree.windows)
            out.put("nodes", tree.nodes)
            out.put("nodeCount", tree.nodeCount)
            out.put("nodesTruncated", tree.truncated)
            out.put("accessibility", jsonObject().put("enabled", true).put("windowsIncluded", true))
            out.put("uiEvents", uiEvents)
            out.put("screenshot", shotJson)
            if (errors.size > 0) out.put("errors", errors)
            return out
        }
    }
}

/** 把无障碍服务暴露给 HTTP 层：未启用/未连接时抛 403 screen_disabled。 */
object AndroidScreenProvider : ScreenProvider {
    override fun snapshot(includeImage: Boolean, maxEdge: Int, maxNodes: Int): JsonObject {
        val svc = ScreenAccessibilityService.connected()
            ?: throw ProtocolError(
                403,
                "screen_disabled",
                "accessibility service is not enabled or not connected; enable it in PhoneBridge → 设置 → 界面快照（无障碍）",
            )
        return svc.captureSnapshot(includeImage, maxEdge, maxNodes)
    }
}
