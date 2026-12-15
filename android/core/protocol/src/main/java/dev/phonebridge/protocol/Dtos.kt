package dev.phonebridge.protocol

import dev.phonebridge.protocol.fs.FsNode

/** DTO builders for protocol v0.1 responses (docs/protocol.md §6, §5). */

fun entryJson(path: String, name: String, node: FsNode): JsonObject {
    val o = jsonObject()
        .put("path", path)
        .put("name", name)
        .put("kind", if (node.isDir) "dir" else "file")
        .put("size", if (node.isDir) 0L else maxOf(node.size, 0L))
    node.lastModifiedMs?.let { o.put("mtimeMs", it) }
    if (!node.isDir) o.put("mime", node.mime.ifEmpty { "application/octet-stream" })
    return o
}

fun errorJson(code: String, message: String): JsonObject =
    jsonObjectOf("error" to jsonObjectOf("code" to code, "message" to message))

fun rootInfoJson(alias: String, name: String): JsonObject =
    jsonObjectOf("alias" to alias, "name" to name, "path" to "/$alias")

fun infoJson(
    deviceId: String,
    deviceName: String,
    platform: String,
    roots: List<JsonObject>,
    timeMs: Long,
): JsonObject {
    val rootsArr = jsonArray()
    for (r in roots) rootsArr.add(r)
    return jsonObjectOf(
        "protoVersion" to Protocol.PROTO_VERSION,
        "deviceId" to deviceId,
        "deviceName" to deviceName,
        "platform" to platform,
        "roots" to rootsArr,
        "limits" to jsonObjectOf(
            "maxTextReadBytes" to Protocol.MAX_TEXT_READ.toLong(),
            "maxTextFileBytes" to Protocol.MAX_TEXT_FILE.toLong(),
            "maxListLimit" to Protocol.MAX_LIST_LIMIT.toLong(),
            "maxSearchLimit" to Protocol.MAX_SEARCH_LIMIT.toLong(),
        ),
        "timeMs" to timeMs,
    )
}

fun listJson(path: String, entries: List<JsonObject>, nextOffset: Int?): JsonObject {
    val arr = jsonArray()
    for (e in entries) arr.add(e)
    return jsonObjectOf("path" to path, "entries" to arr, "nextOffset" to nextOffset)
}

fun searchJson(matches: List<JsonObject>, truncated: Boolean, visited: Int): JsonObject {
    val arr = jsonArray()
    for (m in matches) arr.add(m)
    return jsonObjectOf("matches" to arr, "truncated" to truncated, "visited" to visited)
}

fun readTextJson(
    path: String,
    offset: Long,
    bytesRead: Int,
    totalSize: Long,
    truncated: Boolean,
    text: String,
    encoding: String = "utf-8",
): JsonObject = jsonObjectOf(
    "path" to path,
    "encoding" to encoding,
    "offset" to offset,
    "bytesRead" to bytesRead,
    "totalSize" to totalSize,
    "truncated" to truncated,
    "text" to text,
)
