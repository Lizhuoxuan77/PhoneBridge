#include <napi/native_api.h>
#include <hilog/log.h>
#include <multimedia/player_framework/native_avscreen_capture.h>
#include <multimedia/player_framework/native_avcodec_videoencoder.h>
#include <multimedia/player_framework/native_avbuffer.h>
#include <multimedia/player_framework/native_avbuffer_info.h>
#include <multimedia/player_framework/native_avformat.h>
#include <native_window/external_window.h>

#include <atomic>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace {
constexpr int FLAG_CODEC_CONFIG = 1;
constexpr int FLAG_KEY_FRAME = 2;

struct CastPacket {
    std::vector<uint8_t> payload;
    int flags = 0;
    int width = 0;
    int height = 0;
    int64_t ptsUs = 0;
    std::string error;
};

struct CastContext {
    napi_threadsafe_function tsfn = nullptr;
    OH_AVCodec *encoder = nullptr;
    OH_AVScreenCapture *capture = nullptr;
    OHNativeWindow *window = nullptr;
    std::atomic<bool> running{true};
    std::atomic<bool> cleaned{false};
    int width = 0;
    int height = 0;

    void emit(CastPacket *packet) {
        if (tsfn != nullptr) {
            napi_call_threadsafe_function(tsfn, packet, napi_tsfn_nonblocking);
        } else {
            delete packet;
        }
    }

    void emitError(const std::string &message) {
        if (!running.load()) return;
        auto *packet = new CastPacket();
        packet->error = message;
        emit(packet);
    }

    void cleanup() {
        if (cleaned.exchange(true)) return;
        running.store(false);
        if (capture != nullptr) {
            OH_AVScreenCapture_StopScreenCapture(capture);
            OH_AVScreenCapture_Release(capture);
            capture = nullptr;
        }
        if (encoder != nullptr) {
            OH_VideoEncoder_Stop(encoder);
            OH_VideoEncoder_Destroy(encoder);
            encoder = nullptr;
        }
        if (window != nullptr) {
            OH_NativeWindow_DestroyNativeWindow(window);
            window = nullptr;
        }
    }
};

std::mutex gMutex;
std::map<int, std::shared_ptr<CastContext>> gSessions;
bool gBusy = false;
int gNextId = 1;

void onCodecError(OH_AVCodec *, int32_t errorCode, void *userData) {
    auto *ctx = static_cast<CastContext *>(userData);
    if (ctx != nullptr) ctx->emitError("encoder_error_" + std::to_string(errorCode));
}

void onCodecFormatChanged(OH_AVCodec *, OH_AVFormat *format, void *userData) {
    auto *ctx = static_cast<CastContext *>(userData);
    if (ctx == nullptr || format == nullptr) return;
    uint8_t *config = nullptr;
    size_t size = 0;
    if (!OH_AVFormat_GetBuffer(format, OH_MD_KEY_CODEC_CONFIG, &config, &size) || config == nullptr || size == 0 || size > 1024 * 1024) return;
    auto *packet = new CastPacket();
    packet->payload.assign(config, config + size);
    packet->flags = FLAG_CODEC_CONFIG | FLAG_KEY_FRAME;
    packet->width = ctx->width;
    packet->height = ctx->height;
    ctx->emit(packet);
}
void onCodecInput(OH_AVCodec *, uint32_t, OH_AVBuffer *, void *) {}

void onCodecOutput(OH_AVCodec *codec, uint32_t index, OH_AVBuffer *buffer, void *userData) {
    auto *ctx = static_cast<CastContext *>(userData);
    if (ctx == nullptr || buffer == nullptr) return;
    if (!ctx->running.load()) {
        OH_VideoEncoder_FreeOutputBuffer(codec, index);
        return;
    }
    OH_AVCodecBufferAttr attr{};
    if (OH_AVBuffer_GetBufferAttr(buffer, &attr) == AV_ERR_OK && attr.size > 0 && attr.size <= 8 * 1024 * 1024) {
        uint8_t *addr = OH_AVBuffer_GetAddr(buffer);
        if (addr != nullptr) {
            auto *packet = new CastPacket();
            packet->payload.assign(addr + attr.offset, addr + attr.offset + attr.size);
            packet->width = ctx->width;
            packet->height = ctx->height;
            packet->ptsUs = attr.pts;
            if ((attr.flags & AVCODEC_BUFFER_FLAGS_CODEC_DATA) != 0) {
                packet->flags |= FLAG_CODEC_CONFIG | FLAG_KEY_FRAME;
            }
            if ((attr.flags & AVCODEC_BUFFER_FLAGS_SYNC_FRAME) != 0) packet->flags |= FLAG_KEY_FRAME;
            ctx->emit(packet);
        }
    }
    OH_VideoEncoder_FreeOutputBuffer(codec, index);
}

void onCaptureState(OH_AVScreenCapture *, OH_AVScreenCaptureStateCode state, void *userData) {
    auto *ctx = static_cast<CastContext *>(userData);
    if (ctx == nullptr) return;
    if (state == OH_SCREEN_CAPTURE_STATE_CANCELED) ctx->emitError("cast_authorization_denied");
    if (state == OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER || state == OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER) {
        ctx->emitError("cast_stopped_by_system");
    }
}

void onCaptureError(OH_AVScreenCapture *, int32_t errorCode, void *userData) {
    auto *ctx = static_cast<CastContext *>(userData);
    if (ctx != nullptr) ctx->emitError("capture_error_" + std::to_string(errorCode));
}

// Threadsafe-function trampoline keeps the JS callback alive until capture stops.
struct TsfnData {
    napi_ref callback = nullptr;
    CastContext *ctx = nullptr;
};

void callJsWithCallback(napi_env env, napi_value, void *data, void *packetData) {
    std::unique_ptr<CastPacket> packet(static_cast<CastPacket *>(packetData));
    auto *tsfnData = static_cast<TsfnData *>(data);
    if (env == nullptr || tsfnData == nullptr || packet == nullptr) return;
    napi_value callback;
    if (napi_get_reference_value(env, tsfnData->callback, &callback) != napi_ok) return;
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    napi_value obj;
    napi_create_object(env, &obj);
    if (!packet->error.empty()) {
        napi_value error;
        napi_create_string_utf8(env, packet->error.c_str(), NAPI_AUTO_LENGTH, &error);
        napi_set_named_property(env, obj, "error", error);
    } else {
        void *arrayData = nullptr;
        napi_value array;
        napi_create_arraybuffer(env, packet->payload.size(), &arrayData, &array);
        if (arrayData != nullptr && !packet->payload.empty()) {
            std::memcpy(arrayData, packet->payload.data(), packet->payload.size());
        }
        napi_set_named_property(env, obj, "payload", array);
        napi_value flags, width, height, pts;
        napi_create_int32(env, packet->flags, &flags);
        napi_create_int32(env, packet->width, &width);
        napi_create_int32(env, packet->height, &height);
        napi_create_double(env, static_cast<double>(packet->ptsUs), &pts);
        napi_set_named_property(env, obj, "flags", flags);
        napi_set_named_property(env, obj, "width", width);
        napi_set_named_property(env, obj, "height", height);
        napi_set_named_property(env, obj, "ptsUs", pts);
    }
    napi_call_function(env, undefined, callback, 1, &obj, nullptr);
}

int getInt(napi_env env, napi_value object, const char *name) {
    napi_value value;
    napi_get_named_property(env, object, name, &value);
    int result = 0;
    napi_get_value_int32(env, value, &result);
    return result;
}

bool startNative(const std::shared_ptr<CastContext> &ctx, int width, int height, int fps, int bitrate, std::string &error) {
    ctx->width = width;
    ctx->height = height;
    ctx->encoder = OH_VideoEncoder_CreateByMime(OH_AVCODEC_MIMETYPE_VIDEO_AVC);
    if (ctx->encoder == nullptr) {
        error = "h264_encoder_unavailable";
        return false;
    }
    OH_AVCodecCallback callbacks{onCodecError, onCodecFormatChanged, onCodecInput, onCodecOutput};
    if (OH_VideoEncoder_RegisterCallback(ctx->encoder, callbacks, ctx.get()) != AV_ERR_OK) {
        error = "encoder_callback_failed";
        return false;
    }
    OH_AVFormat *format = OH_AVFormat_CreateVideoFormat(OH_AVCODEC_MIMETYPE_VIDEO_AVC, width, height);
    OH_AVFormat_SetIntValue(format, OH_MD_KEY_PIXEL_FORMAT, AV_PIXEL_FORMAT_SURFACE_FORMAT);
    OH_AVFormat_SetIntValue(format, OH_MD_KEY_FRAME_RATE, fps);
    OH_AVFormat_SetLongValue(format, OH_MD_KEY_BITRATE, bitrate);
    OH_AVFormat_SetIntValue(format, OH_MD_KEY_I_FRAME_INTERVAL, 1);
    const auto configured = OH_VideoEncoder_Configure(ctx->encoder, format);
    OH_AVFormat_Destroy(format);
    if (configured != AV_ERR_OK) {
        error = "encoder_configure_failed_" + std::to_string(configured);
        return false;
    }
    if (OH_VideoEncoder_GetSurface(ctx->encoder, &ctx->window) != AV_ERR_OK || ctx->window == nullptr) {
        error = "encoder_surface_failed";
        return false;
    }
    if (OH_VideoEncoder_Prepare(ctx->encoder) != AV_ERR_OK || OH_VideoEncoder_Start(ctx->encoder) != AV_ERR_OK) {
        error = "encoder_start_failed";
        return false;
    }
    ctx->capture = OH_AVScreenCapture_Create();
    if (ctx->capture == nullptr) {
        error = "capture_unavailable";
        return false;
    }
    OH_AVScreenCaptureConfig config{};
    config.captureMode = OH_CAPTURE_HOME_SCREEN;
    config.dataType = OH_ORIGINAL_STREAM;
    config.videoInfo.videoCapInfo.videoFrameWidth = width;
    config.videoInfo.videoCapInfo.videoFrameHeight = height;
    config.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;
    if (OH_AVScreenCapture_Init(ctx->capture, config) != AV_SCREEN_CAPTURE_ERR_OK) {
        error = "capture_init_failed";
        return false;
    }
    OH_AVScreenCapture_SetMicrophoneEnabled(ctx->capture, false);
    OH_AVScreenCapture_SetStateCallback(ctx->capture, onCaptureState, ctx.get());
    OH_AVScreenCapture_SetErrorCallback(ctx->capture, onCaptureError, ctx.get());
    const auto started = OH_AVScreenCapture_StartScreenCaptureWithSurface(ctx->capture, ctx->window);
    if (started != AV_SCREEN_CAPTURE_ERR_OK) {
        error = "capture_start_failed_" + std::to_string(started);
        return false;
    }
    return true;
}

napi_value available(napi_env env, napi_callback_info) {
    napi_value value;
    napi_get_boolean(env, true, &value);
    return value;
}

napi_value start(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 2) {
        napi_throw_error(env, "bad_request", "start(options, callback) requires two arguments");
        return nullptr;
    }
    const int width = getInt(env, argv[0], "width");
    const int height = getInt(env, argv[0], "height");
    const int fps = getInt(env, argv[0], "fps");
    const int bitrate = getInt(env, argv[0], "bitrate");
    if (width < 2 || height < 2 || fps < 1 || fps > 30 || bitrate < 250000) {
        napi_throw_error(env, "bad_request", "invalid cast parameters");
        return nullptr;
    }
    {
        std::lock_guard<std::mutex> lock(gMutex);
        if (gBusy || !gSessions.empty()) {
            napi_throw_error(env, "cast_busy", "another cast is already active");
            return nullptr;
        }
        gBusy = true;
    }
    auto ctx = std::make_shared<CastContext>();
    auto *tsfnData = new TsfnData();
    tsfnData->ctx = ctx.get();
    napi_ref callback = nullptr;
    napi_create_reference(env, argv[1], 1, &callback);
    tsfnData->callback = callback;
    napi_value resourceName;
    napi_create_string_utf8(env, "PhoneBridgeCast", NAPI_AUTO_LENGTH, &resourceName);
    const auto tsfnStatus = napi_create_threadsafe_function(
        env, argv[1], nullptr, resourceName, 0, 1, tsfnData,
        [](napi_env env, void *data, void *) {
            auto *item = static_cast<TsfnData *>(data);
            if (item != nullptr) {
                if (env != nullptr && item->callback != nullptr) napi_delete_reference(env, item->callback);
                delete item;
            }
        }, tsfnData, callJsWithCallback, &ctx->tsfn);
    std::string error;
    if (tsfnStatus != napi_ok || !startNative(ctx, width, height, fps, bitrate, error)) {
        ctx->cleanup();
        if (ctx->tsfn != nullptr) napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
        std::lock_guard<std::mutex> lock(gMutex);
        gBusy = false;
        napi_throw_error(env, "cast_start_failed", error.empty() ? "native capture start failed" : error.c_str());
        return nullptr;
    }
    int id = 0;
    napi_value result;
    napi_create_object(env, &result);
    {
        std::lock_guard<std::mutex> lock(gMutex);
        id = gNextId++;
        gSessions.emplace(id, ctx);
        gBusy = false;
        napi_value sessionId, widthValue, heightValue;
        napi_create_int32(env, id, &sessionId);
        napi_create_int32(env, width, &widthValue);
        napi_create_int32(env, height, &heightValue);
        napi_set_named_property(env, result, "sessionId", sessionId);
        napi_set_named_property(env, result, "width", widthValue);
        napi_set_named_property(env, result, "height", heightValue);
    }
    OH_LOG_INFO(LOG_APP, "PhoneBridge H.264 capture started: %{public}dx%{public}d", width, height);
    return result;
}

napi_value stop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int id = 0;
    if (argc > 0) napi_get_value_int32(env, argv[0], &id);
    std::shared_ptr<CastContext> ctx;
    {
        std::lock_guard<std::mutex> lock(gMutex);
        auto it = gSessions.find(id);
        if (it != gSessions.end()) {
            ctx = it->second;
            gSessions.erase(it);
        }
    }
    if (ctx != nullptr) {
        ctx->cleanup();
        napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
    }
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    return undefined;
}

napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor properties[] = {
        {"available", nullptr, available, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, stop, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    return exports;
}
} // namespace

static napi_module castModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = init,
    .nm_modname = "phonebridge_cast",
    .nm_priv = nullptr,
    .reserved = {nullptr},
};

extern "C" __attribute__((constructor)) void registerPhoneBridgeCast() {
    napi_module_register(&castModule);
}
