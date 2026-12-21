package com.tgvideo.app;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.ComponentCallbacks2;
import android.content.Context;
import android.content.res.Configuration;
import android.os.Debug;
import android.os.PowerManager;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Build;
import android.webkit.RenderProcessGoneDetail;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.webkit.WebView;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.exoplayer.DecoderReuseEvaluation;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.Tracks;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.SeekParameters;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Plugin Capacitor para ExoPlayer en Android TV.
 * Optimizado para decodificación por hardware de alta velocidad,
 * Scrubbing Mode reactivo, SeekParameters dinámicos y LoadControl ajustado.
 *
 * play() acepta además un objeto opcional "headers" (Referer, Origin, User-Agent, Cookie...)
 * que se aplica a todas las peticiones HTTP del stream (lista, segmentos y claves).
 * Se usa para reproducir señales capturadas por StreamSnifferPlugin.
 */
@CapacitorPlugin(name = "ExoPlayerPlugin")
public class ExoPlayerPlugin extends Plugin {
    private static final String TAG = "TGVideoExoPlayer";

    private ExoPlayer player;
    private PlayerView playerView;
    private DefaultTrackSelector trackSelector;
    private LocalStreamServer streamServer;
    private Handler progressHandler;
    private Runnable progressRunnable;
    private boolean isPlaying = false;
    private boolean isScrubbing = false;

    // Métricas de rendimiento
    private long playbackRequestedAt = 0;
    private long lastSeekRequestedAt = 0;
    private String activeVideoDecoder = "desconocido";

    // Cortes reales (v0.9.69): ExoPlayer ya había reproducido y se queda sin datos
    private boolean hasBeenReady = false;
    private long bufferingStartedAt = 0;
    private long bufferingPositionMs = 0;
    private boolean bufferingAfterSeek = false;

    // v0.9.82: vigilante de congelaciones. ExoPlayer dice «listo y reproduciendo» pero la posición no avanza
    // (decodificador o tele atascados, aunque haya datos de sobra): se avisa al log y se recupera con un salto
    // al mismo punto. También se mide si el hilo principal de la app se queda bloqueado (mando y barra de tiempo).
    private static final long FREEZE_REPORT_MS = 3000;
    private static final long FREEZE_RECOVER_MS = 6000;
    private static final long FREEZE_RECOVER_GAP_MS = 10000;
    private static final int FREEZE_MAX_RECOVERIES = 3;
    private static final long UI_LAG_REPORT_MS = 1500;
    private long wdLastPos = -1;
    private long wdLastMoveAt = 0;
    private long wdFreezeStartedAt = 0;
    private long wdLastRecoveryAt = 0;
    private int wdRecoveries = 0;
    private long tickLastAt = 0;
    private long tickExpectedMs = 0;

    // v0.9.84: informe de salud cada 15 s mientras hay vídeo (memoria de la app y del equipo, disco,
    // recolector de basura, temperatura) y avisos de Android al instante (onTrimMemory, memoria baja,
    // temperatura). Sirve para ver qué pasa justo antes de un bloqueo en teles justas como la Mi TV.
    private static final long HEALTH_INTERVAL_MS = 15000;
    private Runnable healthRunnable;
    private ComponentCallbacks2 memoryCallbacks;
    private Object thermalListener; // PowerManager.OnThermalStatusChangedListener (Android 10+)
    private int warnTrimCount = 0;   // avisos onTrimMemory desde el último informe
    private int warnTrimWorst = 0;   // el nivel más grave recibido en ese tiempo
    private int warnLowMemCount = 0;
    private long healthLastGcCount = -1;
    private long healthLastGcTimeMs = -1;
    private long healthLastBlockingGcMs = -1;
    private int healthDroppedFrames = 0; // fotogramas descartados desde el último informe
    private int healthUiLagCount = 0;
    private long healthUiLagMaxMs = 0;
    private long healthSeq = 0;
    private final SystemStats sysStats = new SystemStats(); // v0.9.88: /proc (caché, escrituras, presión)

    // Búfer ampliado para archivos grandes
    private static final long BIG_FILE_BYTES = 4L * 1024L * 1024L * 1024L; // > 4 GB
    private static final int BIG_TARGET_BUFFER_BYTES = 256 * 1024 * 1024;  // 256 MB
    private boolean bigBufferActive = false;

    // Ajuste de búfer de este dispositivo (Ajustes de dispositivo → Búfer): "auto", "large" o "disk"
    private String bufferMode = "auto";
    private String activeLoadProfile = "";
    private String dolbyAudioMode = AudioOutputConfig.MODE_AUTO; // v0.9.91: "auto" (passthrough) o "decode" (PCM)
    private volatile boolean matchFrameRate = false;  // v0.9.93: Hz de la pantalla = fps del vídeo
    private final DisplayModeMatcher displayMatcher = new DisplayModeMatcher();
    private int startBufferSec = 0;          // segundos de vídeo que se juntan antes de empezar (0 = como siempre)
    private DiskBuffer diskBuffer;           // modo "disk": vídeo guardado por delante en un archivo temporal
    private boolean holdForPrebuffer = false;
    private long holdStartedAt = 0;
    private static final long MAX_HOLD_MS = 5 * 60 * 1000; // nunca esperar más de 5 min para empezar

    /** Hasta 256 MB, pero nunca más de un tercio de la memoria disponible para la app. */
    private static int bigTargetBufferBytes() {
        long maxHeap = Runtime.getRuntime().maxMemory();
        long byHeap = maxHeap > 0 ? maxHeap / 3 : BIG_TARGET_BUFFER_BYTES;
        long target = Math.max(64L * 1024L * 1024L, Math.min((long) BIG_TARGET_BUFFER_BYTES, byHeap));
        return (int) target;
    }

    @Override
    public void load() {
        super.load();
        progressHandler = new Handler(Looper.getMainLooper());
        streamServer = new LocalStreamServer((streamId, start, end, requestId) -> {
            JSObject ev = new JSObject();
            ev.put("streamId", streamId);
            ev.put("start", start);
            ev.put("end", end);
            ev.put("requestId", requestId);
            notifyListeners("needRange", ev);
        });
        streamServer.start();
        // Si Android cierra el motor de la web (falta de memoria o fallo), Capacitor no lo gestiona y
        // la app entera se cierra sin aviso. Se gestiona aquí: se anota para el log y se reabre la pantalla.
        try {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    return handleWebViewGone(detail);
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "No se pudo vigilar el motor de la web: " + t.getMessage());
        }
        registerAndroidWarnings();
        Log.d(TAG, "ExoPlayerPlugin cargado");
    }

    // ---------------- Avisos de Android y salud cada 15 s ----------------

    private static String trimLevelName(int level) {
        switch (level) {
            case ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE: return "RUNNING_MODERATE (memoria del equipo algo baja)";
            case ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW: return "RUNNING_LOW (memoria del equipo baja)";
            case ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL: return "RUNNING_CRITICAL (memoria del equipo crítica, Android va a cerrar procesos)";
            case ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN: return "UI_HIDDEN (la app ha pasado a segundo plano)";
            case ComponentCallbacks2.TRIM_MEMORY_BACKGROUND: return "BACKGROUND";
            case ComponentCallbacks2.TRIM_MEMORY_MODERATE: return "MODERATE";
            case ComponentCallbacks2.TRIM_MEMORY_COMPLETE: return "COMPLETE (la app es la siguiente en cerrarse)";
            default: return "nivel " + level;
        }
    }

    private static String thermalName(int status) {
        switch (status) {
            case 0: return "normal";
            case 1: return "templado (LIGHT)";
            case 2: return "caliente (MODERATE)";
            case 3: return "muy caliente (SEVERE): el sistema reduce rendimiento";
            case 4: return "crítico (CRITICAL)";
            case 5: return "emergencia (EMERGENCY)";
            case 6: return "apagado inminente (SHUTDOWN)";
            default: return "estado " + status;
        }
    }

    private void sendAndroidWarning(String kind, int level, String text) {
        Log.w(TAG, "Aviso de Android [" + kind + "]: " + text);
        JSObject ev = new JSObject();
        ev.put("type", "androidWarning");
        ev.put("kind", kind);
        ev.put("level", level);
        ev.put("text", text);
        ev.put("playing", player != null && player.getPlayWhenReady());
        if (player != null) ev.put("positionMs", player.getCurrentPosition());
        putMemory(ev);
        Runtime rt = Runtime.getRuntime();
        ev.put("javaUsedMB", (rt.totalMemory() - rt.freeMemory()) >> 20);
        ev.put("javaMaxMB", rt.maxMemory() >> 20);
        if (diskBuffer != null) ev.put("diskAheadMB", diskBuffer.aheadOfReader() / 1048576.0);
        try { notifyListeners("onPerformanceMetric", ev); } catch (Exception ignored) {}
    }

    /** Avisos que manda Android (memoria y temperatura): se registran una vez al cargar el plugin. */
    private void registerAndroidWarnings() {
        try {
            memoryCallbacks = new ComponentCallbacks2() {
                @Override
                public void onTrimMemory(int level) {
                    warnTrimCount++;
                    warnTrimWorst = Math.max(warnTrimWorst, level);
                    sendAndroidWarning("trimMemory", level, trimLevelName(level));
                }

                @Override
                public void onLowMemory() {
                    warnLowMemCount++;
                    sendAndroidWarning("lowMemory", 0, "onLowMemory: el equipo se ha quedado sin memoria");
                }

                @Override
                public void onConfigurationChanged(Configuration newConfig) { /* sin uso */ }
            };
            getContext().getApplicationContext().registerComponentCallbacks(memoryCallbacks);
        } catch (Throwable t) {
            Log.w(TAG, "No se pudieron vigilar los avisos de memoria: " + t.getMessage());
        }
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    PowerManager.OnThermalStatusChangedListener l = status -> {
                        if (status >= 1) sendAndroidWarning("thermal", status, "Temperatura: " + thermalName(status));
                    };
                    pm.addThermalStatusListener(getContext().getMainExecutor(), l);
                    thermalListener = l;
                }
            } catch (Throwable t) {
                Log.w(TAG, "No se pudo vigilar la temperatura: " + t.getMessage());
            }
        }
    }

    private void unregisterAndroidWarnings() {
        try {
            if (memoryCallbacks != null) getContext().getApplicationContext().unregisterComponentCallbacks(memoryCallbacks);
        } catch (Throwable ignored) {}
        memoryCallbacks = null;
        if (Build.VERSION.SDK_INT >= 29 && thermalListener != null) {
            try {
                PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
                if (pm != null) pm.removeThermalStatusListener((PowerManager.OnThermalStatusChangedListener) thermalListener);
            } catch (Throwable ignored) {}
        }
        thermalListener = null;
    }

    private static long runtimeStatLong(String key) {
        if (Build.VERSION.SDK_INT < 23) return -1;
        try {
            String v = Debug.getRuntimeStat(key);
            return v != null ? Long.parseLong(v) : -1;
        } catch (Exception e) {
            return -1;
        }
    }

    /** Foto de la salud de la app y del equipo (se envía cada 15 s mientras hay vídeo). */
    private void sendHealthReport() {
        JSObject ev = new JSObject();
        ev.put("type", "health");
        ev.put("seq", ++healthSeq);
        Runtime rt = Runtime.getRuntime();
        ev.put("javaUsedMB", (rt.totalMemory() - rt.freeMemory()) >> 20);
        ev.put("javaMaxMB", rt.maxMemory() >> 20);
        ev.put("nativeHeapMB", Debug.getNativeHeapAllocatedSize() >> 20);
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            ev.put("availMemMB", mi.availMem >> 20);
            ev.put("totalMemMB", mi.totalMem >> 20);
            ev.put("thresholdMB", mi.threshold >> 20); // por debajo de esto Android empieza a cerrar apps
            ev.put("lowMemory", mi.lowMemory);
            ev.put("memoryClassMB", am.getMemoryClass());
            ev.put("largeMemoryClassMB", am.getLargeMemoryClass());
        } catch (Exception ignored) {}
        // Recolector de basura: si se dispara, la app se para a ratos (bloqueos del mando y del vídeo)
        long gcCount = runtimeStatLong("art.gc.gc-count");
        long gcTime = runtimeStatLong("art.gc.gc-time");
        long blockingGc = runtimeStatLong("art.gc.blocking-gc-time");
        if (gcCount >= 0 && healthLastGcCount >= 0) ev.put("gcCount", gcCount - healthLastGcCount);
        if (gcTime >= 0 && healthLastGcTimeMs >= 0) ev.put("gcMs", gcTime - healthLastGcTimeMs);
        if (blockingGc >= 0 && healthLastBlockingGcMs >= 0) ev.put("blockingGcMs", blockingGc - healthLastBlockingGcMs);
        healthLastGcCount = gcCount;
        healthLastGcTimeMs = gcTime;
        healthLastBlockingGcMs = blockingGc;
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
                if (pm != null) ev.put("thermal", pm.getCurrentThermalStatus());
            } catch (Exception ignored) {}
        }
        try { ev.put("cacheFreeMB", getContext().getCacheDir().getUsableSpace() >> 20); } catch (Exception ignored) {}
        if (player != null) {
            long cur = player.getCurrentPosition();
            ev.put("positionMs", cur);
            ev.put("memAheadMs", Math.max(0, player.getBufferedPosition() - cur));
            int st = player.getPlaybackState();
            ev.put("state", st == Player.STATE_BUFFERING ? "buffering" : st == Player.STATE_READY ? "ready" : st == Player.STATE_ENDED ? "ended" : "idle");
            ev.put("playing", player.isPlaying());
            ev.put("isLoading", player.isLoading());
        }
        ev.put("bufferMode", bufferMode);
        if (diskBuffer != null) {
            ev.put("diskAheadMB", diskBuffer.aheadOfReader() / 1048576.0);
            ev.put("diskSpeedMBps", diskBuffer.speedBytesPerSec() / 1048576.0);
            ev.put("diskStalledMs", diskBuffer.stalledMs());
        }
        ev.put("droppedFrames", healthDroppedFrames);
        ev.put("uiLagCount", healthUiLagCount);
        ev.put("uiLagMaxMs", healthUiLagMaxMs);
        ev.put("trimCount", warnTrimCount);
        ev.put("trimWorst", warnTrimWorst);
        ev.put("lowMemCount", warnLowMemCount);
        healthDroppedFrames = 0;
        healthUiLagCount = 0;
        healthUiLagMaxMs = 0;
        warnTrimCount = 0;
        warnTrimWorst = 0;
        warnLowMemCount = 0;
        // La lectura de memoria real del proceso puede tardar decenas de ms en una tele lenta:
        // se hace fuera del hilo principal para que el propio informe no bloquee el mando ni el vídeo.
        new Thread(() -> {
            long t0 = SystemClock.uptimeMillis();
            try {
                // Memoria real de todo el proceso (Java + nativa + motor de la web + gráficos). Tarda pocos ms.
                Debug.MemoryInfo dmi = new Debug.MemoryInfo();
                Debug.getMemoryInfo(dmi);
                ev.put("pssMB", dmi.getTotalPss() >> 10);
                if (Build.VERSION.SDK_INT >= 23) {
                    String gfx = dmi.getMemoryStat("summary.graphics");
                    if (gfx != null) ev.put("graphicsMB", Long.parseLong(gfx) >> 10);
                    String code = dmi.getMemoryStat("summary.native-heap");
                    if (code != null) ev.put("nativePssMB", Long.parseLong(code) >> 10);
                }
            } catch (Exception ignored) {}
            try { sysStats.fill(ev); } catch (Throwable ignored) {}
            ev.put("probeMs", SystemClock.uptimeMillis() - t0);
            Log.i(TAG, "Salud: " + ev.toString());
            try { notifyListeners("onPerformanceMetric", ev); } catch (Exception ignored) {}
        }, "TGVideoHealth").start();
    }

    private void startHealthTimer() {
        stopHealthTimer();
        if (progressHandler == null) return;
        healthLastGcCount = -1;
        healthLastGcTimeMs = -1;
        healthLastBlockingGcMs = -1;
        sysStats.reset();
        healthRunnable = new Runnable() {
            @Override
            public void run() {
                try { sendHealthReport(); } catch (Throwable t) { Log.w(TAG, "Informe de salud fallido: " + t.getMessage()); }
                if (progressHandler != null && healthRunnable == this) progressHandler.postDelayed(this, HEALTH_INTERVAL_MS);
            }
        };
        // Primera foto a los 2 s (justo al empezar), luego cada 15 s
        progressHandler.postDelayed(healthRunnable, 2000);
    }

    private void stopHealthTimer() {
        if (progressHandler != null && healthRunnable != null) progressHandler.removeCallbacks(healthRunnable);
        healthRunnable = null;
    }

    // ---------------- Cierres inesperados (para el log de depuración) ----------------

    private static final String HEALTH_PREFS = "tgvideo_health";

    private SharedPreferences healthPrefs() {
        return getContext().getSharedPreferences(HEALTH_PREFS, Context.MODE_PRIVATE);
    }

    /** El motor de la web ha muerto: se anota qué pasaba y se recrea la actividad (nueva web). */
    private boolean handleWebViewGone(RenderProcessGoneDetail detail) {
        boolean crashed = false;
        int priority = -1;
        if (Build.VERSION.SDK_INT >= 26 && detail != null) {
            crashed = detail.didCrash();
            priority = detail.rendererPriorityAtExit();
        }
        StringBuilder what = new StringBuilder();
        what.append(crashed ? "fallo interno del motor de la web" : "Android cerró el motor de la web (falta de memoria)");
        what.append(" · prioridad ").append(priority);
        Runtime rt = Runtime.getRuntime();
        what.append(" · memoria Java ").append((rt.totalMemory() - rt.freeMemory()) >> 20).append("/").append(rt.maxMemory() >> 20).append(" MB");
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            what.append(" · RAM libre ").append(mi.availMem >> 20).append(" de ").append(mi.totalMem >> 20).append(" MB");
            if (mi.lowMemory) what.append(" (memoria baja)");
        } catch (Exception ignored) {}
        if (player != null) {
            what.append(" · vídeo ").append(player.getPlayWhenReady() ? "reproduciendo" : "en pausa")
                .append(" en ").append(player.getCurrentPosition() / 1000).append(" s");
        }
        if (diskBuffer != null) what.append(" · disco ").append(diskBuffer.aheadOfReader() >> 20).append(" MB por delante");
        Log.e(TAG, "Motor de la web perdido: " + what);
        try {
            healthPrefs().edit()
                .putLong("rendererGoneAt", System.currentTimeMillis())
                .putString("rendererGoneInfo", what.toString())
                .commit();
        } catch (Exception ignored) {}
        try { stopPlayback(); } catch (Exception ignored) {}
        try {
            if (getActivity() != null) {
                getActivity().runOnUiThread(() -> {
                    try { getActivity().recreate(); } catch (Exception e) { Log.e(TAG, "No se pudo reabrir la pantalla", e); }
                });
                return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static String exitReasonName(int r) {
        switch (r) {
            case 1: return "la app se cerró sola (EXIT_SELF)";
            case 2: return "terminada por una señal del sistema (SIGNALED)";
            case 3: return "falta de memoria (LOW_MEMORY)";
            case 4: return "fallo de Java (CRASH)";
            case 5: return "fallo nativo (CRASH_NATIVE)";
            case 6: return "no respondía (ANR)";
            case 7: return "fallo al arrancar (INITIALIZATION_FAILURE)";
            case 8: return "cambio de permisos (PERMISSION_CHANGE)";
            case 9: return "uso excesivo de recursos (EXCESSIVE_RESOURCE_USAGE)";
            case 10: return "cerrada por el usuario (USER_REQUESTED)";
            case 11: return "detenida por el usuario (USER_STOPPED)";
            case 12: return "murió un proceso del que depende (DEPENDENCY_DIED)";
            case 13: return "otro motivo (OTHER)";
            case 14: return "congelada por el sistema (FREEZER)";
            case 15: return "cambio de estado del paquete (PACKAGE_STATE_CHANGE)";
            case 16: return "actualización de la app (PACKAGE_UPDATED)";
            default: return "motivo " + r;
        }
    }

    /**
     * Cierres de la app desde la última consulta (Android 11+: motivo que da el sistema) y, si los hubo,
     * los de solo el motor de la web. Cada cierre se devuelve una sola vez.
     */
    @PluginMethod
    public void getLastExitInfo(PluginCall call) {
        JSArray exits = new JSArray();
        try {
            SharedPreferences prefs = healthPrefs();
            long reportedUpTo = prefs.getLong("exitReportedUpTo", 0);
            long newest = reportedUpTo;
            if (Build.VERSION.SDK_INT >= 30) {
                ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
                List<ApplicationExitInfo> list = am.getHistoricalProcessExitReasons(null, 0, 5);
                for (ApplicationExitInfo info : list) {
                    if (info.getTimestamp() <= reportedUpTo) continue;
                    if (reportedUpTo == 0 && System.currentTimeMillis() - info.getTimestamp() > 24L * 3600 * 1000) continue;
                    JSObject o = new JSObject();
                    o.put("kind", "app");
                    o.put("at", info.getTimestamp());
                    o.put("reason", exitReasonName(info.getReason()));
                    o.put("description", info.getDescription() != null ? info.getDescription() : "");
                    o.put("status", info.getStatus());
                    o.put("importance", info.getImportance());
                    o.put("pssMB", info.getPss() >> 10);
                    o.put("rssMB", info.getRss() >> 10);
                    exits.put(o);
                    newest = Math.max(newest, info.getTimestamp());
                }
            }
            long goneAt = prefs.getLong("rendererGoneAt", 0);
            SharedPreferences.Editor ed = prefs.edit().putLong("exitReportedUpTo", Math.max(newest, System.currentTimeMillis()));
            if (goneAt > 0) {
                JSObject o = new JSObject();
                o.put("kind", "webview");
                o.put("at", goneAt);
                o.put("reason", prefs.getString("rendererGoneInfo", ""));
                exits.put(o);
                ed.remove("rendererGoneAt").remove("rendererGoneInfo");
            }
            ed.apply();
        } catch (Exception e) {
            Log.w(TAG, "No se pudieron leer los cierres anteriores: " + e.getMessage());
        }
        JSObject res = new JSObject();
        res.put("exits", exits);
        res.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(res);
    }

    @PluginMethod
    public void startStreamServer(PluginCall call) {
        int port = streamServer != null ? streamServer.start() : -1;
        JSObject res = new JSObject();
        res.put("port", port);
        call.resolve(res);
    }

    @PluginMethod
    public void registerStream(PluginCall call) {
        String id = call.getString("id");
        long size = call.getData().optLong("size", 0L);
        String mime = call.getString("mime", "video/mp4");
        String name = call.getString("name", "video.mp4");

        if (streamServer != null && id != null) {
            streamServer.registerStream(id, size, mime, name);
        }
        JSObject res = new JSObject();
        res.put("registered", true);
        call.resolve(res);
    }

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url");
        String mime = call.getString("mime", "");
        long resumeAtMs = (long) (call.getData().optDouble("resumeAt", 0.0) * 1000.0);
        // Tamaño del archivo: los vídeos de más de 4 GB (mucho bitrate) usan un búfer mayor
        final long fileSize = call.getData().optLong("size", 0L);
        // Búfer elegido en este dispositivo (wifi inestable): "auto", "large" (memoria) o "disk" (archivo temporal)
        final String reqMode = call.getString("bufferMode", "auto");
        final int reqStartSec = Math.max(0, Math.min(300, call.getData().optInt("startBufferSec", 0)));
        final long reqDiskBytes = Math.max(0L, call.getData().optLong("diskBufferMb", 2048L)) * 1024L * 1024L;
        final String reqDolby = AudioOutputConfig.normalizeMode(call.getString("dolbyAudio", AudioOutputConfig.MODE_AUTO));
        matchFrameRate = call.getData().optBoolean("matchFrameRate", false);
        playbackRequestedAt = System.currentTimeMillis();

        // Cabeceras HTTP opcionales (Referer, Origin, User-Agent, Cookie...)
        final Map<String, String> httpHeaders = new HashMap<>();
        String uaTmp = null;
        JSObject headersObj = call.getObject("headers");
        if (headersObj != null) {
            Iterator<String> keys = headersObj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = headersObj.optString(k, "");
                if (v == null || v.isEmpty()) continue;
                if ("user-agent".equalsIgnoreCase(k)) uaTmp = v;
                else httpHeaders.put(k, v);
            }
        }
        final String userAgent = uaTmp;

        getActivity().runOnUiThread(() -> {
            try {
                boolean wantBig = fileSize > BIG_FILE_BYTES;
                // Archivo temporal: solo para vídeos de Telegram (túnel local) con tamaño conocido y espacio libre
                long diskBytes = 0;
                boolean useDisk = "disk".equals(reqMode) && url != null && isLocalTunnel(url)
                        && httpHeaders.isEmpty() && userAgent == null && fileSize > 0;
                if (useDisk) {
                    diskBytes = DiskBuffer.usableBytes(getContext(), reqDiskBytes);
                    if (diskBytes < DiskBuffer.MIN_USEFUL_BYTES) {
                        Log.w(TAG, "Sin espacio para el búfer en archivo temporal (" + (diskBytes >> 20) + " MB): se usa búfer ampliado en memoria");
                        useDisk = false;
                    }
                }
                String mode = useDisk ? "disk" : ("large".equals(reqMode) || "disk".equals(reqMode) ? "large" : "auto");
                // El modo Dolby también se fija al crear el reproductor (salida de sonido)
                String profile = mode + "|" + wantBig + "|" + reqStartSec + "|" + reqDolby;
                // Con archivo temporal el reproductor se recrea siempre: el lector del vídeo anterior no debe
                // seguir vivo leyendo de un búfer que se va a borrar
                if (player != null && (!profile.equals(activeLoadProfile) || diskBuffer != null)) {
                    // El búfer se fija al crear el reproductor: se recrea si cambia el tipo de archivo o el ajuste
                    stopPlayback();
                }
                releaseDiskBuffer();
                bufferMode = mode;
                startBufferSec = reqStartSec;
                dolbyAudioMode = reqDolby;
                if (player == null) {
                    initExoPlayer(wantBig);
                    activeLoadProfile = profile;
                }
                // Vídeo nuevo (el reproductor puede reutilizarse): el arranque no cuenta como corte
                hasBeenReady = false;
                resetFreezeWatch();
                bufferingStartedAt = 0;

                if (url != null) {
                    MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(Uri.parse(url));
                    // Pista de tipo para directos HLS cuya URL no termina en .m3u8
                    boolean looksHls = (mime != null && mime.toLowerCase().contains("mpegurl"))
                            || url.toLowerCase().contains(".m3u8");
                    if (looksHls) {
                        itemBuilder.setMimeType(MimeTypes.APPLICATION_M3U8);
                    }
                    MediaItem mediaItem = itemBuilder.build();

                    if (!httpHeaders.isEmpty() || userAgent != null) {
                        // Señal capturada de una web: peticiones con Referer/Origin/Cookie/User-Agent
                        player.setMediaSource(buildHttpMediaSource(mediaItem, httpHeaders, userAgent));
                    } else if (useDisk) {
                        // Vídeo de Telegram guardado por delante en un archivo temporal (wifi inestable)
                        diskBuffer = new DiskBuffer(getContext(), Uri.parse(url), fileSize, diskBytes);
                        diskBuffer.start();
                        Log.i(TAG, "Búfer en archivo temporal: hasta " + (diskBytes >> 20) + " MB, espera inicial " + startBufferSec + " s");
                        player.setMediaSource(buildDiskMediaSource(mediaItem, diskBuffer));
                    } else if (isLocalTunnel(url)) {
                        // Vídeo de Telegram por el servidor local: tiempos de espera y reintentos propios
                        player.setMediaSource(buildLocalTunnelMediaSource(mediaItem));
                    } else {
                        player.setMediaItem(mediaItem);
                    }
                    if (resumeAtMs > 0) {
                        player.setSeekParameters(SeekParameters.CLOSEST_SYNC);
                        player.seekTo(resumeAtMs);
                        player.setSeekParameters(SeekParameters.DEFAULT);
                    }
                    player.prepare();
                    if (diskBuffer != null && startBufferSec > 0) {
                        // Se prepara pero no arranca hasta juntar los segundos elegidos (ver checkPrebuffer)
                        holdForPrebuffer = true;
                        holdStartedAt = System.currentTimeMillis();
                        player.pause();
                    } else {
                        holdForPrebuffer = false;
                        player.play();
                    }
                }

                startProgressTimer();
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "Error iniciando reproducción", e);
                call.reject("Error al iniciar ExoPlayer: " + e.getMessage());
            }
        });
    }

    private static boolean isLocalTunnel(String url) {
        return url != null && (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:"));
    }

    /**
     * MediaSource para el túnel local de Telegram (LocalStreamServer).
     * Con los valores por defecto de ExoPlayer (8 s de espera de lectura) bastaba con que un bloque de
     * Telegram tardase un poco más para que ExoPlayer diera la conexión por perdida, esperase hasta 5 s y
     * volviera a empezar; tras 3 fallos seguidos abandonaba. Eso era la carga «a tirones» y los vídeos que
     * no llegaban a arrancar. Aquí se espera lo que de verdad puede tardar un bloque y se reintenta más,
     * sin pausas largas: lo ya descargado sigue en la caché de la capa JS y se sirve al momento.
     */
    private MediaSource buildLocalTunnelMediaSource(MediaItem item) {
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setConnectTimeoutMs(10000)
                .setReadTimeoutMs(60000);
        DefaultLoadErrorHandlingPolicy retry = new DefaultLoadErrorHandlingPolicy(12) {
            @Override
            public long getRetryDelayMsFor(LoadErrorHandlingPolicy.LoadErrorInfo info) {
                long d = super.getRetryDelayMsFor(info);
                if (d == C.TIME_UNSET) return d;           // error definitivo (p. ej. formato no soportado)
                return Math.min(1500, 300L * info.errorCount);
            }
        };
        return new DefaultMediaSourceFactory(getContext())
                .setDataSourceFactory(http)
                .setLoadErrorHandlingPolicy(retry)
                .createMediaSource(item);
    }

    /** MediaSource que lee solo del archivo temporal (DiskBuffer). Mismos reintentos que el túnel local. */
    private MediaSource buildDiskMediaSource(MediaItem item, DiskBuffer disk) {
        DefaultLoadErrorHandlingPolicy retry = new DefaultLoadErrorHandlingPolicy(12) {
            @Override
            public long getRetryDelayMsFor(LoadErrorHandlingPolicy.LoadErrorInfo info) {
                long d = super.getRetryDelayMsFor(info);
                if (d == C.TIME_UNSET) return d;
                return Math.min(1500, 300L * info.errorCount);
            }
        };
        return new DefaultMediaSourceFactory(getContext())
                .setDataSourceFactory(disk.playerFactory())
                .setLoadErrorHandlingPolicy(retry)
                .createMediaSource(item);
    }

    private void releaseDiskBuffer() {
        holdForPrebuffer = false;
        if (diskBuffer != null) {
            diskBuffer.stop();
            diskBuffer = null;
        }
    }

    /**
     * Espera inicial con archivo temporal: arranca cuando hay por delante los segundos elegidos
     * (calculados con el tamaño y la duración del vídeo), o a los 5 min como mucho.
     * Mientras, avisa a la app de cuánto lleva para que lo muestre en pantalla.
     */
    private void checkPrebuffer() {
        if (!holdForPrebuffer || player == null || diskBuffer == null) return;
        long dur = player.getDuration();
        long cur = Math.max(0, player.getCurrentPosition());
        long total = diskBuffer.totalSize();
        long needBytes;
        if (dur > 0 && dur != C.TIME_UNSET) {
            double bytesPerMs = (double) total / dur;
            needBytes = (long) (bytesPerMs * startBufferSec * 1000L);
            long buffMs = Math.max(0, player.getBufferedPosition() - cur);
            long have = diskBuffer.aheadOfReader() + (long) (bytesPerMs * buffMs);
            long remainingBytes = (long) (bytesPerMs * Math.max(0, dur - cur));
            needBytes = Math.min(needBytes, Math.min(diskBuffer.capacityAhead(), remainingBytes));
            boolean timedOut = System.currentTimeMillis() - holdStartedAt > MAX_HOLD_MS;
            JSObject ev = new JSObject();
            ev.put("haveMB", have / 1048576.0);
            ev.put("needMB", needBytes / 1048576.0);
            ev.put("speedMBps", diskBuffer.speedBytesPerSec() / 1048576.0);
            ev.put("seconds", startBufferSec);
            boolean ready = have >= needBytes && player.getPlaybackState() == Player.STATE_READY;
            ev.put("done", ready || timedOut);
            notifyListeners("onPrebuffer", ev);
            if (ready || timedOut) {
                holdForPrebuffer = false;
                Log.i(TAG, "Espera inicial completada: " + (have >> 20) + " MB por delante" + (timedOut ? " (tiempo máximo)" : ""));
                player.play();
            }
        } else {
            JSObject ev = new JSObject();
            ev.put("haveMB", diskBuffer.aheadOfReader() / 1048576.0);
            ev.put("needMB", 0);
            ev.put("speedMBps", diskBuffer.speedBytesPerSec() / 1048576.0);
            ev.put("seconds", startBufferSec);
            ev.put("done", false);
            notifyListeners("onPrebuffer", ev);
        }
    }

    /**
     * Crea un MediaSource cuyas peticiones HTTP(S) incluyen las cabeceras indicadas.
     * Las cabeceras se aplican a la lista, los segmentos y las claves del stream.
     */
    private MediaSource buildHttpMediaSource(MediaItem item, Map<String, String> headers, String userAgent) {
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(20000)
                .setDefaultRequestProperties(headers);
        if (userAgent != null && !userAgent.isEmpty()) {
            http.setUserAgent(userAgent);
        }
        DefaultDataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(getContext(), http);
        return new DefaultMediaSourceFactory(dataSourceFactory).createMediaSource(item);
    }

    /**
     * Inicializa ExoPlayer con LoadControl optimizado, aceleración por hardware
     * y listeners analíticos de tiempo de respuesta. Salida de sonido: AudioOutputConfig.java.
     */

    private void initExoPlayer(boolean bigFile) {
        bigBufferActive = bigFile;
        hasBeenReady = false;
        resetFreezeWatch();
        bufferingStartedAt = 0;
        // 1. Configuración de búfer ajustada (LoadControl)
        DefaultLoadControl loadControl;
        int startMs = startBufferSec * 1000;
        if ("disk".equals(bufferMode)) {
            // Archivo temporal: el colchón grande está en disco; en memoria basta uno pequeño (10-20 s,
            // 32 MB como mucho; v0.9.87, antes 15-30 s y 64 MB) en teles con 1-2 GB de RAM.
            // La espera inicial la hace checkPrebuffer(); tras un corte se juntan 5 s (están en disco).
            loadControl = new DefaultLoadControl.Builder()
                    .setBufferDurationsMs(10000, 20000, 2500, 5000)
                    .setTargetBufferBytes(Math.min(32 * 1024 * 1024, bigTargetBufferBytes()))
                    .setBackBuffer(10000, true)
                    .setPrioritizeTimeOverSizeThresholds(false)
                    .build();
        } else if ("large".equals(bufferMode)) {
            // Búfer ampliado en memoria (wifi inestable): más colchón y espera inicial elegida (por defecto 10 s).
            // El límite en MB manda: en equipos con poca memoria arranca al llenarlo aunque falten segundos.
            int start = startMs > 0 ? startMs : 10000;
            int min = Math.max(60000, start);
            loadControl = new DefaultLoadControl.Builder()
                    .setBufferDurationsMs(min, Math.max(180000, min + 30000), start, Math.max(20000, Math.min(start, 60000)))
                    .setTargetBufferBytes(bigTargetBufferBytes())
                    .setBackBuffer(10000, true)
                    .setPrioritizeTimeOverSizeThresholds(false)
                    .build();
        } else if (bigFile) {
            // Vídeos de más de 4 GB (remux 4K, 30-80 Mbps): búfer mucho mayor para aguantar los
            // altibajos de Telegram. Límite en MB para no agotar la memoria de los Android TV.
            loadControl = new DefaultLoadControl.Builder()
                    .setBufferDurationsMs(
                            50000,  // minBufferMs: 50s
                            120000, // maxBufferMs: 120s
                            2500,   // bufferForPlaybackMs: arranca con 2,5s (antes 5s: tardaba mucho en empezar)
                            15000   // bufferForPlaybackAfterRebufferMs: tras un corte se junta un colchón de 15 s
                                    // (con 5 s, si Telegram va justo, se volvía a cortar enseguida: tirón tras tirón)
                    )
                    .setTargetBufferBytes(bigTargetBufferBytes())
                    .setBackBuffer(10000, true)
                    .setPrioritizeTimeOverSizeThresholds(false)
                    .build();
        } else {
            // Reducimos tiempos de inicio y retenemos 30s de búfer posterior para rebobinados instantáneos
            loadControl = new DefaultLoadControl.Builder()
                    .setBufferDurationsMs(
                            25000, // minBufferMs: 25s
                            50000, // maxBufferMs: 50s
                            2500,  // bufferForPlaybackMs: 2.5s para evitar saltos y arranques prematuros
                            8000   // bufferForPlaybackAfterRebufferMs: 8 s tras un corte para no encadenar tirones
                    )
                    .setBackBuffer(30000, true) // Retener 30s de historial de fotogramas clave
                    .setPrioritizeTimeOverSizeThresholds(true)
                    .build();
        }

        // 2. RenderersFactory enfocado a decodificación por hardware con MediaCodec
        //
        // v0.9.83 — cortes de sonido con el búfer lleno (log MiTV 17/12: «Audio sin datos a tiempo» con
        // 15-33 s ya cargados en memoria y cientos de MB en disco). No faltan datos: es el hilo que
        // reproduce, que en esa tele se queda parado 0,7-1,3 s de vez en cuando, y la salida de sonido
        // solo guardaba 500 ms. Dos cambios:
        //  - el sonido guarda 1,5 s por delante (entre 1 y 2 s), así un parón de ~1 s ya no se oye;
        //  - el decodificador de vídeo trabaja en su propio hilo (modo asíncrono de MediaCodec; Media3 solo
        //    lo activa por defecto desde Android 12 y la MiTV va con Android 11). Antes cada fotograma
        //    esperaba al decodificador dentro del mismo hilo que alimenta el sonido.
        final String sinkDolbyMode = dolbyAudioMode;
        DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(getContext()) {
            @Override
            protected AudioSink buildAudioSink(Context context, boolean enableFloatOutput, boolean enableAudioOutputPlaybackParams) {
                return AudioOutputConfig.buildSink(context, enableFloatOutput, enableAudioOutputPlaybackParams, sinkDolbyMode);
            }
        }
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF)
                .setEnableDecoderFallback(true)
                .setMediaCodecSelector(MediaCodecSelector.DEFAULT)
                .forceEnableMediaCodecAsynchronousQueueing();

        // 3. TrackSelector
        trackSelector = new DefaultTrackSelector(getContext());

        // 4. Instancia de ExoPlayer
        player = new ExoPlayer.Builder(getContext(), renderersFactory)
                .setTrackSelector(trackSelector)
                .setLoadControl(loadControl)
                .build();

        // Parámetro de búsqueda por defecto
        player.setSeekParameters(SeekParameters.DEFAULT);

        // 5. AnalyticsListener para métricas de tiempo a primer fotograma y decodificadores
        player.addAnalyticsListener(new AnalyticsListener() {
            @Override
            public void onRenderedFirstFrame(EventTime eventTime, Object output, long renderTimeMs) {
                long elapsed = System.currentTimeMillis() - playbackRequestedAt;
                Log.i(TAG, "Primer fotograma renderizado tras inicio en " + elapsed + " ms");
                JSObject ev = new JSObject();
                ev.put("type", "firstFrame");
                ev.put("elapsedMs", elapsed);
                notifyListeners("onPerformanceMetric", ev);
            }

            // v0.9.93: fps del vídeo frente a Hz de la pantalla (y cambio de Hz si está activado)
            @Override
            public void onVideoInputFormatChanged(EventTime eventTime, Format format, DecoderReuseEvaluation reuse) {
                final float fps = format.frameRate;
                final int w = format.width, h = format.height;
                if (fps <= 1f && player != null) { // v0.9.94: el archivo no dice sus fps (MKV): se miden
                    // v0.9.95: la resolución (4K) se cambia ya, sin esperar a medir los fps
                    getActivity().runOnUiThread(() -> {
                        JSObject ev = displayMatcher.apply(getActivity(), 0f, w, h, matchFrameRate);
                        if (ev != null) notifyListeners("onPerformanceMetric", ev);
                    });
                    displayMatcher.estimateFps(player, getActivity(), w, h, matchFrameRate, ev -> notifyListeners("onPerformanceMetric", ev));
                    return;
                }
                getActivity().runOnUiThread(() -> {
                    JSObject ev = displayMatcher.apply(getActivity(), fps, w, h, matchFrameRate);
                    if (ev != null) notifyListeners("onPerformanceMetric", ev);
                });
            }

            @Override
            public void onVideoDecoderInitialized(EventTime eventTime, String decoderName, long initializedTimestampMs, long initializationDurationMs) {
                activeVideoDecoder = decoderName != null ? decoderName : "hardware";
                Log.i(TAG, "Decodificador de hardware seleccionado: " + activeVideoDecoder + " (inicializado en " + initializationDurationMs + " ms)");
                JSObject ev = new JSObject();
                ev.put("type", "decoderInit");
                ev.put("decoder", activeVideoDecoder);
                ev.put("durationMs", initializationDurationMs);
                notifyListeners("onPerformanceMetric", ev);
            }

            @Override
            public void onSeekStarted(EventTime eventTime) {
                lastSeekRequestedAt = System.currentTimeMillis();
            }

            @Override
            public void onDroppedVideoFrames(EventTime eventTime, int droppedFrames, long elapsedMs) {
                healthDroppedFrames += droppedFrames;
                if (droppedFrames > 10) {
                    Log.w(TAG, "Frames descartados detectados: " + droppedFrames + " en " + elapsedMs + " ms");
                    // v0.9.71: también al log de la app (el decodificador que no da abasto se nota como desfase)
                    JSObject ev = new JSObject();
                    ev.put("type", "droppedFrames");
                    ev.put("count", droppedFrames);
                    ev.put("elapsedMs", elapsedMs);
                    notifyListeners("onPerformanceMetric", ev);
                }
            }

            // v0.9.71: diagnóstico de audio para los desfases de sonido e imagen
            @Override
            public void onAudioInputFormatChanged(EventTime eventTime, Format format,
                    androidx.media3.exoplayer.DecoderReuseEvaluation decoderReuseEvaluation) {
                JSObject ev = new JSObject();
                ev.put("type", "audioFormat");
                ev.put("mime", format.sampleMimeType);
                ev.put("codecs", format.codecs);
                ev.put("channels", format.channelCount);
                ev.put("sampleRate", format.sampleRate);
                ev.put("bitrate", format.bitrate);
                ev.put("language", format.language);
                notifyListeners("onPerformanceMetric", ev);
            }

            @Override
            public void onAudioDecoderInitialized(EventTime eventTime, String decoderName,
                    long initializedTimestampMs, long initializationDurationMs) {
                JSObject ev = new JSObject();
                ev.put("type", "audioDecoder");
                ev.put("decoder", decoderName);
                notifyListeners("onPerformanceMetric", ev);
            }

            // v0.9.91: ¿el Dolby/DTS sale sin decodificar (passthrough) o como PCM? (tirones con AC3)
            @Override
            public void onAudioTrackInitialized(EventTime eventTime, AudioSink.AudioTrackConfig audioTrackConfig) {
                JSObject ev = new JSObject();
                ev.put("type", "audioOutput");
                ev.put("passthrough", AudioOutputConfig.isPassthrough(audioTrackConfig.encoding));
                ev.put("encodingName", AudioOutputConfig.encodingName(audioTrackConfig.encoding));
                ev.put("sampleRate", audioTrackConfig.sampleRate);
                ev.put("dolbyMode", sinkDolbyMode);
                notifyListeners("onPerformanceMetric", ev);
            }

            @Override
            public void onAudioUnderrun(EventTime eventTime, int bufferSize, long bufferSizeMs, long elapsedSinceLastFeedMs) {
                JSObject ev = new JSObject();
                ev.put("type", "audioUnderrun");
                ev.put("bufferMs", bufferSizeMs);
                ev.put("sinceFeedMs", elapsedSinceLastFeedMs);
                // v0.9.82: lo que había en memoria y en disco en ese momento (¿faltaban datos o no?)
                if (player != null) ev.put("memAheadMs", Math.max(0, player.getBufferedPosition() - player.getCurrentPosition()));
                if (diskBuffer != null) ev.put("diskAheadMB", diskBuffer.aheadOfReader() / 1048576.0);
                putMemory(ev);
                notifyListeners("onPerformanceMetric", ev);
            }

            @Override
            public void onAudioSinkError(EventTime eventTime, Exception audioSinkError) {
                JSObject ev = new JSObject();
                ev.put("type", "audioSinkError");
                ev.put("message", String.valueOf(audioSinkError));
                notifyListeners("onPerformanceMetric", ev);
            }
        });

        // 6. Listener de estados estándar
        player.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_BUFFERING) {
                    // Solo cuenta si ya se estaba reproduciendo (el arranque se mide con firstFrame)
                    if (hasBeenReady && bufferingStartedAt == 0) {
                        bufferingStartedAt = System.currentTimeMillis();
                        bufferingPositionMs = player != null ? player.getCurrentPosition() : 0;
                        bufferingAfterSeek = bufferingStartedAt - lastSeekRequestedAt < 3000;
                    }
                } else if (bufferingStartedAt > 0) {
                    long stalled = System.currentTimeMillis() - bufferingStartedAt;
                    bufferingStartedAt = 0;
                    Log.w(TAG, "Corte de reproducción: " + stalled + " ms en " + bufferingPositionMs + " ms");
                    JSObject ev = new JSObject();
                    ev.put("type", "rebuffer");
                    ev.put("durationMs", stalled);
                    ev.put("positionMs", bufferingPositionMs);
                    ev.put("afterSeek", bufferingAfterSeek);
                    if (diskBuffer != null) {
                        ev.put("diskAheadMB", diskBuffer.aheadOfReader() / 1048576.0);
                        ev.put("diskSpeedMBps", diskBuffer.speedBytesPerSec() / 1048576.0);
                    }
                    notifyListeners("onPerformanceMetric", ev);
                }
                if (state == Player.STATE_READY) {
                    hasBeenReady = true;
                    JSObject ret = new JSObject();
                    ret.put("state", "ready");
                    ret.put("duration", player.getDuration() / 1000.0);
                    notifyListeners("onReady", ret);
                } else if (state == Player.STATE_ENDED) {
                    notifyListeners("onEnded", new JSObject());
                }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                Log.e(TAG, "Error de reproducción", error);
                JSObject ret = new JSObject();
                ret.put("code", error.getErrorCodeName());
                ret.put("message", error.getMessage() != null ? error.getMessage() : error.getErrorCodeName());
                notifyListeners("onPlayerError", ret);
            }

            @Override
            public void onIsPlayingChanged(boolean playing) {
                isPlaying = playing;
                JSObject ret = new JSObject();
                ret.put("isPlaying", playing);
                notifyListeners("onPlayingChanged", ret);
            }
        });

        // 7. Layout del reproductor
        android.view.LayoutInflater inflater = android.view.LayoutInflater.from(getContext());
        int layoutRes = getContext().getResources().getIdentifier("exo_player_layout", "layout", getContext().getPackageName());
        if (layoutRes != 0) {
            playerView = (PlayerView) inflater.inflate(layoutRes, null);
        } else {
            playerView = new PlayerView(getContext());
            playerView.setUseController(false);
            playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        }
        playerView.setPlayer(player);

        ViewGroup parent = (ViewGroup) getBridge().getWebView().getParent();
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        );
        int webViewIndex = parent.indexOfChild(getBridge().getWebView());
        parent.addView(playerView, webViewIndex, params);

        getBridge().getWebView().setBackgroundColor(Color.TRANSPARENT);
    }

    /**
     * Activa o desactiva el Scrubbing Mode interactivo.
     * Durante el desplazamiento interactivo por la barra de tiempo:
     * - Activa setScrubbingModeEnabled(true)
     * - Cambia SeekParameters a CLOSEST_SYNC para que el hardware pinte fotogramas al instante
     * Al terminar, restablece SeekParameters a EXACT y apaga Scrubbing Mode.
     */
    @PluginMethod
    public void setScrubbingMode(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        isScrubbing = enabled;

        getActivity().runOnUiThread(() -> {
            if (player != null) {
                player.setScrubbingModeEnabled(enabled);

                if (enabled) {
                    player.setSeekParameters(SeekParameters.CLOSEST_SYNC);
                } else {
                    player.setSeekParameters(SeekParameters.DEFAULT);
                }
            }
            call.resolve();
        });
    }

    /**
     * Posicionamiento temporal. Soporta salto rápido a sync frame (fast: true)
     * o salto exacto fotograma a fotograma (exact: true).
     */
    @PluginMethod
    public void seekTo(PluginCall call) {
        double posSeconds = call.getDouble("position", 0.0);
        boolean fast = call.getBoolean("fast", false);
        boolean exact = call.getBoolean("exact", false);
        long targetMs = (long) (Math.max(0.0, posSeconds) * 1000.0);

        getActivity().runOnUiThread(() -> {
            if (player != null) {
                if (fast || isScrubbing) {
                    player.setSeekParameters(SeekParameters.CLOSEST_SYNC);
                } else if (exact) {
                    player.setSeekParameters(SeekParameters.DEFAULT);
                }
                player.seekTo(targetMs);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void getPlaybackMetrics(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject res = new JSObject();
            if (player != null) {
                res.put("currentTime", player.getCurrentPosition() / 1000.0);
                res.put("duration", player.getDuration() > 0 ? player.getDuration() / 1000.0 : 0.0);
                res.put("bufferedPosition", player.getBufferedPosition() / 1000.0);
                res.put("isPlaying", player.isPlaying());
                res.put("isScrubbing", isScrubbing);
                res.put("videoDecoder", activeVideoDecoder);
            }
            call.resolve(res);
        });
    }

    @PluginMethod
    public void getTracks(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            try {
                JSObject result = new JSObject();
                JSArray audio = new JSArray();
                JSArray text = new JSArray();
                if (player != null) {
                    Tracks tracks = player.getCurrentTracks();
                    if (tracks != null) {
                        for (int groupIndex = 0; groupIndex < tracks.getGroups().size(); groupIndex++) {
                            Tracks.Group group = tracks.getGroups().get(groupIndex);
                            if (group == null) continue;
                            int type = group.getType();
                            if (type != C.TRACK_TYPE_AUDIO && type != C.TRACK_TYPE_TEXT) continue;
                            int trackCount = group.length;
                            for (int trackIndex = 0; trackIndex < trackCount; trackIndex++) {
                                try {
                                    if (!group.isTrackSupported(trackIndex)) continue;
                                } catch (Throwable ignored) {}
                                Format format = group.getTrackFormat(trackIndex);
                                if (format == null) continue;
                                JSObject item = new JSObject();
                                item.put("group", groupIndex);
                                item.put("track", trackIndex);
                                item.put("language", format.language != null ? format.language : "");
                                item.put("label", format.label != null ? format.label : "");
                                try {
                                    item.put("selected", group.isTrackSelected(trackIndex));
                                } catch (Throwable t) {
                                    item.put("selected", false);
                                }
                                item.put("type", type == C.TRACK_TYPE_AUDIO ? "audio" : "text");
                                if (type == C.TRACK_TYPE_AUDIO) audio.put(item);
                                else text.put(item);
                            }
                        }
                    }
                }
                result.put("audio", audio);
                result.put("text", text);
                call.resolve(result);
            } catch (Throwable t) {
                call.reject("getTracks falló: " + (t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName()));
            }
        });
    }

    @PluginMethod
    public void selectTrack(PluginCall call) {
        String typeName = call.getString("type", "audio");
        int groupIndex = call.getData().optInt("group", -1);
        int trackIndex = call.getData().optInt("track", -1);
        boolean enabled = call.getData().optBoolean("enabled", true);
        getActivity().runOnUiThread(() -> {
            if (player == null) { call.reject("ExoPlayer no está activo"); return; }
            int trackType = "text".equals(typeName) ? C.TRACK_TYPE_TEXT : C.TRACK_TYPE_AUDIO;
            if (trackType == C.TRACK_TYPE_TEXT && !enabled) {
                player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                        .clearOverridesOfType(trackType).setTrackTypeDisabled(trackType, true).build());
                call.resolve();
                return;
            }
            Tracks groups = player.getCurrentTracks();
            if (groupIndex < 0 || groupIndex >= groups.getGroups().size()) {
                call.reject("Grupo de pista no disponible"); return;
            }
            Tracks.Group group = groups.getGroups().get(groupIndex);
            if (trackIndex < 0 || trackIndex >= group.length || group.getType() != trackType) {
                call.reject("Pista no disponible"); return;
            }
            TrackSelectionOverride override = new TrackSelectionOverride(group.getMediaTrackGroup(), trackIndex);
            player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                    .clearOverridesOfType(trackType).addOverride(override)
                    .setTrackTypeDisabled(trackType, false).build());
            call.resolve();
        });
    }

    @PluginMethod
    public void keepScreenOn(PluginCall call) {
        final boolean enabled = call.getBoolean("enabled", true);
        getActivity().runOnUiThread(() -> {
            try {
                if (enabled) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } catch (Throwable ignored) {}
            call.resolve();
        });
    }

    @PluginMethod
    public void togglePlay(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (player != null) {
                if (holdForPrebuffer) { holdForPrebuffer = false; player.play(); }
                else if (player.isPlaying()) player.pause();
                else player.play();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (player != null) player.pause();
            call.resolve();
        });
    }

    @PluginMethod
    public void resume(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            holdForPrebuffer = false;
            if (player != null) player.play();
            call.resolve();
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            stopPlayback();
            call.resolve();
        });
    }

    /**
     * Simula un toque físico en la pantalla en las coordenadas indicadas (para pulsar Play,
     * pausar o activar pantalla completa en reproductores web externos con el mando a distancia).
     */
    @PluginMethod
    public void simulateClick(PluginCall call) {
        double nx = call.getDouble("normalizedX", -1.0);
        double ny = call.getDouble("normalizedY", -1.0);
        double px = call.getDouble("x", 0.0);
        double py = call.getDouble("y", 0.0);
        getActivity().runOnUiThread(() -> {
            try {
                WebView wv = getBridge().getWebView();
                if (wv != null) {
                    float targetX;
                    float targetY;
                    if (nx >= 0 && ny >= 0) {
                        targetX = (float) (nx * wv.getWidth());
                        targetY = (float) (ny * wv.getHeight());
                    } else {
                        float density = getContext().getResources().getDisplayMetrics().density;
                        targetX = (float) (px * density);
                        targetY = (float) (py * density);
                    }
                    long t = SystemClock.uptimeMillis();
                    MotionEvent down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, targetX, targetY, 0);
                    MotionEvent up = MotionEvent.obtain(t, t + 60, MotionEvent.ACTION_UP, targetX, targetY, 0);
                    wv.dispatchTouchEvent(down);
                    wv.dispatchTouchEvent(up);
                    down.recycle();
                    up.recycle();
                }
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "Error simulando click en pantalla", e);
                call.resolve();
            }
        });
    }

    private void resetFreezeWatch() {
        wdLastPos = -1;
        wdLastMoveAt = 0;
        wdFreezeStartedAt = 0;
        wdLastRecoveryAt = 0;
        wdRecoveries = 0;
    }

    /** RAM libre del equipo (para saber si la tele va justa de memoria cuando hay cortes). */
    private void putMemory(JSObject ev) {
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            ev.put("availMemMB", mi.availMem >> 20);
            ev.put("lowMemory", mi.lowMemory);
        } catch (Exception ignored) {}
    }

    /**
     * Vigilante (cada 400 ms): si ExoPlayer está listo, con orden de reproducir, sin esperas propias y la
     * posición no se mueve, es una congelación (no un corte por falta de datos, que sería STATE_BUFFERING).
     */
    private void checkFreeze(long cur, long buf, int st) {
        long now = SystemClock.uptimeMillis();
        boolean shouldMove = st == Player.STATE_READY && player.getPlayWhenReady() && !holdForPrebuffer
                && !isScrubbing && player.getPlaybackParameters().speed > 0f;
        if (!shouldMove || cur != wdLastPos) {
            if (wdFreezeStartedAt > 0 && shouldMove) {
                JSObject ev = new JSObject();
                ev.put("type", "freezeEnd");
                ev.put("stuckMs", now - wdFreezeStartedAt);
                ev.put("recoveries", wdRecoveries);
                notifyListeners("onPerformanceMetric", ev);
            }
            if (shouldMove || st != Player.STATE_BUFFERING) wdFreezeStartedAt = 0; // un salto de recuperación pasa por «cargando»
            wdLastPos = cur;
            wdLastMoveAt = now;
            return;
        }
        long stuck = now - wdLastMoveAt;
        if (stuck >= FREEZE_REPORT_MS && wdFreezeStartedAt == 0) {
            wdFreezeStartedAt = wdLastMoveAt;
            JSObject ev = new JSObject();
            ev.put("type", "freeze");
            ev.put("stuckMs", stuck);
            ev.put("positionMs", cur);
            ev.put("memAheadMs", Math.max(0, buf - cur));
            ev.put("isLoading", player.isLoading());
            ev.put("decoder", activeVideoDecoder);
            if (diskBuffer != null) {
                ev.put("diskAheadMB", diskBuffer.aheadOfReader() / 1048576.0);
                ev.put("diskStalledMs", diskBuffer.stalledMs());
            }
            putMemory(ev);
            Log.w(TAG, "Congelación: listo pero sin avanzar " + stuck + " ms en " + cur + " ms · memoria por delante "
                    + Math.max(0, buf - cur) + " ms");
            notifyListeners("onPerformanceMetric", ev);
        }
        if (stuck >= FREEZE_RECOVER_MS && wdRecoveries < FREEZE_MAX_RECOVERIES
                && now - wdLastRecoveryAt >= FREEZE_RECOVER_GAP_MS) {
            wdRecoveries++;
            wdLastRecoveryAt = now;
            wdLastMoveAt = now; // se da margen al salto antes de volver a contar
            Log.w(TAG, "Congelación de " + stuck + " ms: recuperando con salto al mismo punto (" + wdRecoveries + ")");
            JSObject ev = new JSObject();
            ev.put("type", "freezeRecover");
            ev.put("stuckMs", stuck);
            ev.put("attempt", wdRecoveries);
            notifyListeners("onPerformanceMetric", ev);
            player.seekTo(cur);
        }
    }

    private void startProgressTimer() {
        stopProgressTimer();
        tickLastAt = 0;
        progressRunnable = new Runnable() {
            @Override
            public void run() {
                long tickNow = SystemClock.uptimeMillis();
                if (tickLastAt > 0) {
                    long late = tickNow - tickLastAt - tickExpectedMs;
                    if (late >= UI_LAG_REPORT_MS) {
                        // El hilo principal estuvo bloqueado: mando, barra de tiempo y avisos se paran
                        Log.w(TAG, "Hilo principal bloqueado " + late + " ms");
                        healthUiLagCount++;
                        healthUiLagMaxMs = Math.max(healthUiLagMaxMs, late);
                        JSObject ev = new JSObject();
                        ev.put("type", "uiLag");
                        ev.put("ms", late);
                        notifyListeners("onPerformanceMetric", ev);
                    }
                }
                tickLastAt = tickNow;
                if (player != null) {
                    long cur = player.getCurrentPosition();
                    long dur = player.getDuration();
                    long buf = player.getBufferedPosition();
                    JSObject ret = new JSObject();
                    ret.put("currentTime", cur / 1000.0);
                    ret.put("duration", dur > 0 ? dur / 1000.0 : 0.0);
                    ret.put("bufferedTime", buf > 0 ? buf / 1000.0 : 0.0);
                    ret.put("isPlaying", player.isPlaying());
                    int st = player.getPlaybackState();
                    ret.put("state", st == Player.STATE_BUFFERING ? "buffering" : st == Player.STATE_READY ? "ready" : st == Player.STATE_ENDED ? "ended" : "idle");
                    ret.put("bigBuffer", bigBufferActive);
                    ret.put("bufferMode", bufferMode);
                    if (diskBuffer != null) {
                        // Hasta dónde llega lo guardado en el archivo temporal, pasado a tiempo del vídeo
                        // (aproximado: bytes → segundos en proporción al tamaño del archivo)
                        long ahead = diskBuffer.aheadOfReader();
                        long total = diskBuffer.totalSize();
                        ret.put("diskAheadMB", ahead / 1048576.0);
                        ret.put("diskSpeedMBps", diskBuffer.speedBytesPerSec() / 1048576.0);
                        ret.put("diskStalledMs", diskBuffer.stalledMs());
                        if (total > 0 && dur > 0) {
                            double frac = Math.min(1.0, (diskBuffer.readerPosition() + ahead) / (double) total);
                            ret.put("diskBufferedTime", frac * dur / 1000.0);
                        }
                    }
                    ret.put("isScrubbing", isScrubbing);
                    notifyListeners("onPlaybackProgress", ret);
                    checkFreeze(cur, buf, st);
                }
                if (player != null && diskBuffer != null) {
                    // Ritmo del archivo temporal: más despacio en pausa (la espera inicial no cuenta como pausa)
                    diskBuffer.setPlayback(player.getDuration() == C.TIME_UNSET ? 0 : player.getDuration(),
                            !player.getPlayWhenReady() && !holdForPrebuffer, startBufferSec);
                }
                checkPrebuffer();
                tickExpectedMs = isScrubbing ? 200 : 400;
                progressHandler.postDelayed(this, tickExpectedMs);
            }
        };
        progressHandler.post(progressRunnable);
        startHealthTimer();
    }

    private void stopProgressTimer() {
        if (progressHandler != null && progressRunnable != null) {
            progressHandler.removeCallbacks(progressRunnable);
        }
        stopHealthTimer();
    }

    private void stopPlayback() {
        stopProgressTimer();
        if (streamServer != null) {
            streamServer.cleanPending();
        }
        if (player != null) {
            player.setScrubbingModeEnabled(false);
            player.stop();
            player.clearMediaItems();
            player.release();
            player = null;
        }
        activeLoadProfile = "";
        releaseDiskBuffer();
        displayMatcher.restore(getActivity());
        if (playerView != null) {
            ViewGroup parent = (ViewGroup) playerView.getParent();
            if (parent != null) parent.removeView(playerView);
            playerView = null;
        }
        try {
            getBridge().getWebView().setBackgroundColor(Color.TRANSPARENT);
        } catch (Exception ignored) {}
        isScrubbing = false;
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        stopPlayback();
        unregisterAndroidWarnings();
        if (streamServer != null) {
            streamServer.stop();
        }
    }
}
