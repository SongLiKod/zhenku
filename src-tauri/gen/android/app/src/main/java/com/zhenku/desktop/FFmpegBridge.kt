package com.zhenku.desktop

import android.util.Log
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.FFmpegKitConfig
import com.arthenica.ffmpegkit.ReturnCode

/**
 * Rust 通过 JNI 调用的 FFmpegKit 桥接。
 * FFmpegKit 的 Java 包名保持 com.arthenica.ffmpegkit，即使使用 maintained 版本。
 */
object FFmpegBridge {
    @JvmStatic
    fun version(): String {
        return try {
            val version = FFmpegKitConfig.getFFmpegVersion()
            Log.i("ZhenkuFFmpeg", "version: $version")
            if (version.isNullOrBlank()) "FFmpegKit 已加载（版本未知）" else version
        } catch (error: Throwable) {
            Log.e("ZhenkuFFmpeg", "version failed", error)
            "FFmpegKit 不可用：${error.message ?: error.javaClass.simpleName}"
        }
    }

    @JvmStatic
    fun execute(command: String): String {
        return try {
            Log.i("ZhenkuFFmpeg", "execute start: $command")
            val session = FFmpegKit.execute(command)
            Log.i("ZhenkuFFmpeg", "execute finished: ${session.returnCode}")
            if (ReturnCode.isSuccess(session.returnCode)) {
                session.output ?: "FFmpeg 执行成功"
            } else {
                val reason = session.failStackTrace ?: session.output ?: "未知错误"
                "FFmpeg 执行失败（${session.returnCode}）：$reason"
            }
        } catch (error: Throwable) {
            Log.e("ZhenkuFFmpeg", "execute failed", error)
            "FFmpegKit 执行异常：${error.message ?: error.javaClass.simpleName}"
        }
    }
}
