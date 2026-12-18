cmake_minimum_required(VERSION 3.16)
project(phonebridge_cast)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(phonebridge_cast SHARED phonebridge_cast.cpp)

target_link_libraries(phonebridge_cast
    PUBLIC libace_napi.z.so
    PUBLIC libhilog_ndk.z.so
    PUBLIC libnative_avscreen_capture.so
    PUBLIC libnative_media_venc.so
    PUBLIC libnative_media_core.so
    PUBLIC libnative_media_codecbase.so
    PUBLIC libnative_window.so
    PUBLIC libnative_buffer.so
)
