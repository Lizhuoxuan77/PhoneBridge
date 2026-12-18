package dev.phonebridge.protocol

import dev.phonebridge.protocol.fs.FsNode

/** DTO builders for protocol v0.3 responses (docs/protocol.md §6, §5). */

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

fun rootInfoJson(alias: String, name: String, status: String = "ok", writable: Boolean = false): JsonObject =
    jsonObjectOf(
        "alias" to alias, "name" to name, "path" to "/$alias", "status" to status,
        "writable" to writable, "readMode" to "allow", "writeMode" to if (writable) "allow" else "deny",
    )

fun capabilitiesJson(
    indexEnabled: Boolean = true,
    screenEnabled: Boolean = false,
    controlEnabled: Boolean = false,
    castEnabled: Boolean = false,
): JsonObject = jsonObjectOf(
    "pairing" to PairingCrypto.CAPABILITY,
    "recent" to true,
    "thumbnail" to true,
    "searchFilters" to true,
    "index" to indexEnabled,
    "zip" to true,
    "inbox" to true,
    "audit" to true,
    "writes" to true,
    "screen" to screenEnabled,
    "control" to controlEnabled,
    "cast" to castEnabled,
    "textEncodings" to jsonArray().also { arr -> for (e in Protocol.TEXT_ENCODINGS) arr.add(e) },
)

fun infoJson(
    deviceId: String,
    deviceName: String,
    platform: String,
    roots: List<JsonObject>,
    timeMs: Long,
    capabilities: JsonObject = capabilitiesJson(),
    sessionExpiresAtMs: Long? = null,
): JsonObject {
    val rootsArr = jsonArray()
    for (r in roots) rootsArr.add(r)
    val o = jsonObjectOf(
        "protoVersion" to Protocol.PROTO_VERSION,
        "deviceId" to deviceId,
        "deviceName" to deviceName,
        "platform" to platform,
        "capabilities" to capabilities,
        "roots" to rootsArr,
        "limits" to jsonObjectOf(
            "maxTextReadBytes" to Protocol.MAX_TEXT_READ.toLong(),
            "maxTextFileBytes" to Protocol.MAX_TEXT_FILE.toLong(),
            "maxListLimit" to Protocol.MAX_LIST_LIMIT.toLong(),
            "maxSearchLimit" to Protocol.MAX_SEARCH_LIMIT.toLong(),
            "maxRecentLimit" to Protocol.MAX_RECENT_LIMIT.toLong(),
            "maxWriteBytes" to Protocol.MAX_WRITE_BYTES.toLong(),
            "maxZipFiles" to Protocol.MAX_ZIP_FILES.toLong(),
            "maxZipBytes" to Protocol.MAX_ZIP_BYTES.toLong(),
        ),
        "timeMs" to timeMs,
    )
    sessionExpiresAtMs?.let { o.put("sessionExpiresAtMs", it) }
    return o
}

fun listJson(path: String, entries: List<JsonObject>, nextOffset: Int?): JsonObject {
    val arr = jsonArray()
    for (e in entries) arr.add(e)
    return jsonObjectOf("path" to path, "entries" to arr, "nextOffset" to nextOffset)
}

fun searchJson(
    matches: List<JsonObject>,
    truncated: Boolean,
    visited: Int,
    total: Int = matches.size,
    source: String = "walk",
): JsonObject {
    val arr = jsonArray()
    for (m in matches) arr.add(m)
    return jsonObjectOf(
        "matches" to arr,
        "truncated" to truncated,
        "visited" to visited,
        "total" to total,
        "source" to source,
    )
}

fun readTextJson(
    path: String,
    offset: Long,
    bytesRead: Int,
    totalSize: Long,
    truncated: Boolean,
    text: String,
    encoding: String = "utf-8",
    lineStart: Int? = null,
    lineEnd: Int? = null,
    totalLines: Int? = null,
): JsonObject {
    val o = jsonObjectOf(
        "path" to path,
        "encoding" to encoding,
        "offset" to offset,
        "bytesRead" to bytesRead,
        "totalSize" to totalSize,
        "truncated" to truncated,
        "text" to text,
    )
    lineStart?.let { o.put("lineStart", it) }
    lineEnd?.let { o.put("lineEnd", it) }
    totalLines?.let { o.put("totalLines", it) }
    return o
}
