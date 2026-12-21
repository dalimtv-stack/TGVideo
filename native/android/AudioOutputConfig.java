package com.tgvideo.app;

import android.content.Context;

import androidx.media3.common.C;
import androidx.media3.common.util.Util;
import androidx.media3.exoplayer.audio.AudioCapabilities;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioTrackBufferSizeProvider;

/**
 * Salida de sonido de ExoPlayer (sacado de ExoPlayerPlugin en v0.9.91 para mantenerlo por debajo de 1500 líneas).
 *
 * v0.9.83 — el sonido guarda 1,5 s por delante (entre 1 y 2 s): en la MiTV el hilo que reproduce se queda parado
 * 0,7-1,3 s de vez en cuando y con los 500 ms de Media3 se oían cortes con el búfer lleno.
 *
 * v0.9.91 — modo Dolby/DTS elegido en Ajustes de dispositivo:
 *  - "auto": como siempre. Si la tele o la barra de sonido aceptan AC3/E-AC3/DTS, se envía sin decodificar
 *    (passthrough).
 *  - "decode": se ignora el passthrough y el audio lo decodifica el propio equipo (MediaCodec) y sale como PCM.
 *    En varios equipos (MiTV, Fire TV) el passthrough da tirones: el reloj del audio que usa ExoPlayer para
 *    sincronizar la imagen avanza a saltos y los fotogramas salen a destiempo. Si el equipo no tiene
 *    decodificador para ese formato, esa pista se queda sin sonido (el ajuste lo avisa).
 */
final class AudioOutputConfig {
    static final String MODE_AUTO = "auto";
    static final String MODE_DECODE = "decode";

    private static final int AUDIO_BUFFER_MIN_US = 1_000_000;
    private static final int AUDIO_BUFFER_TARGET_US = 1_500_000;
    private static final int AUDIO_BUFFER_MAX_US = 2_000_000;

    private AudioOutputConfig() {}

    static String normalizeMode(String mode) {
        return MODE_DECODE.equals(mode) ? MODE_DECODE : MODE_AUTO;
    }

    @SuppressWarnings("deprecation")
    static AudioSink buildSink(Context context, boolean enableFloatOutput, boolean enableAudioOutputPlaybackParams,
            String dolbyMode) {
        DefaultAudioSink.Builder builder;
        if (MODE_DECODE.equals(dolbyMode)) {
            // Sin contexto Media3 no consulta lo que acepta la salida HDMI y usa las capacidades por defecto
            // (solo PCM): así nunca elige passthrough y busca un decodificador en el equipo.
            builder = new DefaultAudioSink.Builder()
                    .setAudioCapabilities(AudioCapabilities.DEFAULT_AUDIO_CAPABILITIES);
        } else {
            builder = new DefaultAudioSink.Builder(context);
        }
        return builder
                .setEnableFloatOutput(enableFloatOutput)
                .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParams)
                .setAudioTrackBufferSizeProvider(new DefaultAudioTrackBufferSizeProvider.Builder()
                        .setMinPcmBufferDurationUs(AUDIO_BUFFER_MIN_US)
                        .setTargetPcmBufferDurationUs(AUDIO_BUFFER_TARGET_US)
                        .setMaxPcmBufferDurationUs(AUDIO_BUFFER_MAX_US)
                        .build())
                .build();
    }

    /** true si la salida va sin decodificar (AC3, E-AC3, DTS…). */
    static boolean isPassthrough(int encoding) {
        return encoding != C.ENCODING_INVALID && !Util.isEncodingLinearPcm(encoding);
    }

    static String encodingName(int encoding) {
        switch (encoding) {
            case C.ENCODING_PCM_16BIT: return "PCM 16 bits";
            case C.ENCODING_PCM_FLOAT: return "PCM float";
            case C.ENCODING_PCM_24BIT: return "PCM 24 bits";
            case C.ENCODING_PCM_32BIT: return "PCM 32 bits";
            case C.ENCODING_PCM_8BIT: return "PCM 8 bits";
            case C.ENCODING_AC3: return "AC3";
            case C.ENCODING_E_AC3: return "E-AC3";
            case C.ENCODING_E_AC3_JOC: return "E-AC3 Atmos";
            case C.ENCODING_AC4: return "AC4";
            case C.ENCODING_DTS: return "DTS";
            case C.ENCODING_DTS_HD: return "DTS-HD";
            case C.ENCODING_DOLBY_TRUEHD: return "TrueHD";
            default: return "código " + encoding;
        }
    }
}