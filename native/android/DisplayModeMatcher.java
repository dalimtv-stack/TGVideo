package com.tgvideo.app;

import android.app.Activity;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Display;
import android.view.Window;
import android.view.WindowManager;

import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.video.VideoFrameMetadataListener;

import com.getcapacitor.JSObject;

import java.util.Arrays;

/**
 * v0.9.93 — Ajusta la frecuencia de la pantalla (Hz) a la del vídeo, como Kodi o Stremio con
 * «ajuste de frecuencia» activado.
 *
 * Una película a 23,976 fps en una pantalla a 60 Hz no puede mostrar todos los fotogramas el mismo
 * tiempo: unos se ven 3 refrescos y otros 2 (3:2). En los movimientos de cámara se nota como microtirones
 * o «saltos» de imagen aunque no se pierda ningún fotograma. Con la pantalla a 24/23,976 Hz (o 48)
 * cada fotograma dura lo mismo.
 *
 * Se elige un modo de la pantalla con la MISMA resolución que el actual y una frecuencia que sea un
 * múltiplo exacto de los fps del vídeo. Si la tele no tiene ninguno, no se cambia nada (el log lo dice).
 * Al cerrar el vídeo se devuelve la pantalla a su modo normal.
 *
 * Todo se llama desde el hilo principal (UI).
 *
 * v0.9.95: los vídeos 4K ponen la pantalla en un modo 4K si la tele lo ofrece y está en uno menor
 * (siempre, aunque el ajuste de Hz esté apagado). Al cerrar el vídeo vuelve a su modo normal.
 *
 * v0.9.94: muchos MKV no guardan sus fps en la cabecera (ExoPlayer los da como «desconocidos») y entonces
 * no se hacía nada ni salía nada en el log. Ahora se miden con las marcas de tiempo de los primeros
 * fotogramas (ver estimateFps) y se aplica lo mismo con el valor medido.
 */
final class DisplayModeMatcher {
    // 23,976 frente a 24 es un 0,1 %: se acepta, pero se prefiere el exacto
    private static final float MAX_ERROR = 0.0015f;

    private static final String TAG = "TGVideoDisplayMode";
    private static final int EST_FRAMES = 96;                 // unos 4 s de vídeo a 24 fps
    // Frecuencias habituales: el valor medido se ajusta a la más cercana si está a menos del 0,05 %
    private static final float[] STANDARD_FPS = {23.976f, 24f, 25f, 29.97f, 30f, 47.952f, 48f, 50f, 59.94f, 60f};

    private boolean changed = false;
    private String lastKey = null; // fps + resolución del último vídeo revisado

    interface Sink { void emit(JSObject ev); }
    private VideoFrameMetadataListener estimator;
    private ExoPlayer estimatorPlayer;

    /**
     * Revisa el vídeo que empieza. Devuelve el evento para el log (o null si no hay nada nuevo que contar).
     * @param fps fps del vídeo; 0 o menos = aún no se saben (solo se ajusta la resolución)
     * @param enabled si el usuario ha activado el ajuste de Hz; si no, los Hz solo se informan.
     *
     * v0.9.95: un vídeo 4K pone la pantalla en 4K si la tele lo admite y está en un modo menor
     * (p. ej. el sistema a 1080p). Esto va siempre, tenga o no activado el ajuste de Hz; con el ajuste
     * de Hz se elige además la frecuencia del vídeo dentro de los modos 4K. Si la tele solo ofrece
     * modos 1080p (muchas teles con el menú a 1080p y el vídeo en un plano aparte a 4K), no se toca.
     */
    JSObject apply(Activity activity, float fps, int width, int height, boolean enabled) {
        if (activity == null || Build.VERSION.SDK_INT < 23) return null;
        boolean knownFps = fps > 1f;
        String key = (knownFps ? Math.round(fps * 1000f) : -1) + "|" + width + "x" + height;
        if (key.equals(lastKey)) return null;                       // mismo vídeo / misma frecuencia
        lastKey = key;

        Window window = activity.getWindow();
        Display display = activity.getWindowManager().getDefaultDisplay();
        if (window == null || display == null) return null;
        Display.Mode current = display.getMode();
        Display.Mode[] modes = display.getSupportedModes();
        boolean wants4k = is4k(width, height);
        boolean curIs4k = current.getPhysicalHeight() >= 2000 || current.getPhysicalWidth() >= 3600;
        Display.Mode[] uhd = wants4k && !curIs4k ? modesAtLeast4k(modes) : new Display.Mode[0];
        boolean resChange = uhd.length > 0;
        if (!knownFps && !resChange) return null;                  // nada que ajustar aún (se miden los fps)

        JSObject ev = new JSObject();
        ev.put("type", "videoOutput");
        ev.put("fps", knownFps ? Math.round(fps * 1000f) / 1000.0 : 0);
        ev.put("width", width);
        ev.put("height", height);
        ev.put("refreshBefore", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
        ev.put("resolutionBefore", current.getPhysicalWidth() + "x" + current.getPhysicalHeight());
        ev.put("enabled", enabled);
        ev.put("modes", describeModes(modes, current));
        if (wants4k && !curIs4k && !resChange) ev.put("reason4k", "la pantalla no ofrece ningún modo 4K (solo " + current.getPhysicalWidth() + "x" + current.getPhysicalHeight() + ")");

        // Modos entre los que elegir: los 4K si hace falta cambiar de resolución; si no, los de la resolución actual
        Display.Mode[] pool = resChange ? uhd : sameResolution(modes, current);
        float curErr = knownFps ? error(current.getRefreshRate(), fps) : Float.MAX_VALUE;
        ev.put("matchesAlready", knownFps && curErr <= MAX_ERROR);

        Display.Mode best = null;
        if (enabled && knownFps) best = pickByFps(pool, fps);
        if (best == null && resChange) best = closestRefresh(pool, current.getRefreshRate());
        if (best == null && enabled && knownFps && curErr > MAX_ERROR) ev.put("reason", "la pantalla no tiene ningún modo a esa frecuencia");
        if (best == null || best.getModeId() == current.getModeId()
                || (!resChange && (!enabled || curErr <= MAX_ERROR))) {
            ev.put("switched", false);
            ev.put("refreshAfter", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
            ev.put("resolutionAfter", current.getPhysicalWidth() + "x" + current.getPhysicalHeight());
            return ev;
        }
        try {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.preferredDisplayModeId = best.getModeId();
            window.setAttributes(lp);
            changed = true;
            ev.put("switched", true);
            ev.put("refreshAfter", Math.round(best.getRefreshRate() * 1000f) / 1000.0);
            ev.put("resolutionAfter", best.getPhysicalWidth() + "x" + best.getPhysicalHeight());
        } catch (Exception e) {
            ev.put("switched", false);
            ev.put("reason", "Android no permitió el cambio: " + e.getMessage());
            ev.put("refreshAfter", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
            ev.put("resolutionAfter", current.getPhysicalWidth() + "x" + current.getPhysicalHeight());
        }
        return ev;
    }

    /** 4K (también los recortes de cine, p. ej. 3840x1600). */
    static boolean is4k(int width, int height) {
        return width >= 3200 || height >= 2000;
    }

    private static Display.Mode[] modesAtLeast4k(Display.Mode[] modes) {
        if (modes == null) return new Display.Mode[0];
        java.util.ArrayList<Display.Mode> out = new java.util.ArrayList<>();
        for (Display.Mode m : modes) if (m.getPhysicalHeight() >= 2000 || m.getPhysicalWidth() >= 3600) out.add(m);
        return out.toArray(new Display.Mode[0]);
    }

    private static Display.Mode[] sameResolution(Display.Mode[] modes, Display.Mode current) {
        if (modes == null) return new Display.Mode[0];
        java.util.ArrayList<Display.Mode> out = new java.util.ArrayList<>();
        for (Display.Mode m : modes) {
            if (m.getPhysicalWidth() == current.getPhysicalWidth() && m.getPhysicalHeight() == current.getPhysicalHeight()) out.add(m);
        }
        return out.toArray(new Display.Mode[0]);
    }

    /** El modo con la frecuencia más parecida a la actual (a igualdad, la mayor): para cambiar solo de resolución. */
    private static Display.Mode closestRefresh(Display.Mode[] modes, float refresh) {
        Display.Mode best = null;
        float bestDiff = Float.MAX_VALUE;
        for (Display.Mode m : modes) {
            float diff = Math.abs(m.getRefreshRate() - refresh);
            if (diff < bestDiff - 0.01f || (Math.abs(diff - bestDiff) <= 0.01f && best != null && m.getRefreshRate() > best.getRefreshRate())) {
                best = m;
                bestDiff = diff;
            }
        }
        return best;
    }

    /**
     * El archivo no dice sus fps: se miden con las marcas de tiempo de los primeros EST_FRAMES fotogramas
     * (la mediana de la separación entre ellos, para que un salto no la estropee) y se llama a apply().
     * Llamar desde el hilo principal; el resultado llega por sink, también en el hilo principal.
     */
    void estimateFps(ExoPlayer player, Activity activity, int width, int height, boolean enabled, Sink sink) {
        if (player == null || activity == null || Build.VERSION.SDK_INT < 23) return;
        stopEstimate();
        final long[] pts = new long[EST_FRAMES];
        final int[] count = {0};
        final Handler main = new Handler(Looper.getMainLooper());
        final VideoFrameMetadataListener[] self = new VideoFrameMetadataListener[1];
        self[0] = (presentationTimeUs, releaseTimeNs, format, mediaFormat) -> {
            // Hilo de reproducción de ExoPlayer: solo se apuntan las marcas
            if (count[0] >= EST_FRAMES) return;
            pts[count[0]++] = presentationTimeUs;
            if (count[0] == EST_FRAMES) main.post(() -> {
                if (estimator != self[0]) return; // vídeo cerrado o cambiado entretanto
                stopEstimate();
                float fps = fpsFrom(pts);
                if (fps <= 1f) { Log.w(TAG, "No se pudieron medir los fps del vídeo"); return; }
                JSObject ev = apply(activity, fps, width, height, enabled);
                if (ev != null) {
                    ev.put("estimated", true);
                    sink.emit(ev);
                }
            });
        };
        estimator = self[0];
        estimatorPlayer = player;
        try {
            player.setVideoFrameMetadataListener(estimator);
        } catch (Exception e) {
            estimator = null;
            estimatorPlayer = null;
        }
    }

    private void stopEstimate() {
        ExoPlayer p = estimatorPlayer;
        VideoFrameMetadataListener l = estimator;
        estimator = null;
        estimatorPlayer = null;
        if (p != null && l != null) {
            try { p.clearVideoFrameMetadataListener(l); } catch (Exception ignored) {}
        }
    }

    /** fps a partir de las marcas de tiempo (µs) de fotogramas seguidos; -1 si no salen cuentas. */
    static float fpsFrom(long[] pts) {
        long[] d = new long[pts.length - 1];
        int n = 0;
        for (int i = 1; i < pts.length; i++) {
            long dt = pts[i] - pts[i - 1];
            if (dt > 2000 && dt < 200000) d[n++] = dt; // entre 5 y 500 fps; fuera: saltos o repetidos
        }
        if (n < EST_FRAMES / 2) return -1f;
        Arrays.sort(d, 0, n);
        long median = d[n / 2];
        // Media de los cercanos a la mediana: las marcas vienen redondeadas a µs (41708/41709 a 23,976 fps)
        long sum = 0;
        int m = 0;
        for (int i = 0; i < n; i++) {
            if (Math.abs(d[i] - median) * 20 <= median) { sum += d[i]; m++; }
        }
        if (m == 0) return -1f;
        float fps = 1_000_000f * m / sum;
        // La más cercana de las habituales, si está a menos del 0,05 % (24 y 23,976 se distinguen: 0,1 %)
        float best = fps, bestErr = 0.0005f;
        for (float std : STANDARD_FPS) {
            float err = Math.abs(fps - std) / std;
            if (err < bestErr) { best = std; bestErr = err; }
        }
        return best;
    }

    /** Devuelve la pantalla a su modo normal (al cerrar el vídeo). */
    void restore(Activity activity) {
        lastKey = null;
        // El reproductor ya está liberado: solo se olvida la medición en curso
        estimator = null;
        estimatorPlayer = null;
        if (!changed || activity == null || Build.VERSION.SDK_INT < 23) return;
        changed = false;
        try {
            Window window = activity.getWindow();
            if (window == null) return;
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.preferredDisplayModeId = 0; // 0 = sin preferencia: la tele vuelve a su modo de siempre
            window.setAttributes(lp);
        } catch (Exception ignored) {}
    }

    /** Error relativo entre la frecuencia de la pantalla y el múltiplo de fps más cercano. */
    private static float error(float refresh, float fps) {
        int k = Math.round(refresh / fps);
        if (k < 1) return Float.MAX_VALUE;
        return Math.abs(refresh / k - fps) / fps;
    }

    /** Dentro de los modos dados, el de frecuencia múltiplo exacto de los fps (el más exacto y el múltiplo más bajo). */
    private static Display.Mode pickByFps(Display.Mode[] modes, float fps) {
        if (modes == null) return null;
        Display.Mode best = null;
        float bestErr = Float.MAX_VALUE;
        int bestK = Integer.MAX_VALUE;
        for (Display.Mode m : modes) {
            float err = error(m.getRefreshRate(), fps);
            if (err > MAX_ERROR) continue;
            int k = Math.round(m.getRefreshRate() / fps);
            // Primero el más exacto (23,976 antes que 24); a igualdad, el múltiplo más bajo (24 antes que 48)
            if (err < bestErr - 0.0001f || (Math.abs(err - bestErr) <= 0.0001f && k < bestK)) {
                best = m;
                bestErr = err;
                bestK = k;
            }
        }
        return best;
    }

    /** Todos los modos de la pantalla agrupados por resolución, p. ej. «1920x1080 a 50, 60 Hz; 3840x2160 a 24, 60 Hz». */
    private static String describeModes(Display.Mode[] modes, Display.Mode current) {
        if (modes == null) return "";
        java.util.LinkedHashMap<String, StringBuilder> byRes = new java.util.LinkedHashMap<>();
        String curRes = current.getPhysicalWidth() + "x" + current.getPhysicalHeight();
        byRes.put(curRes, new StringBuilder());
        for (Display.Mode m : modes) {
            String res = m.getPhysicalWidth() + "x" + m.getPhysicalHeight();
            StringBuilder sb = byRes.computeIfAbsent(res, k -> new StringBuilder());
            sb.append(sb.length() > 0 ? ", " : "").append(Math.round(m.getRefreshRate() * 1000f) / 1000.0);
        }
        StringBuilder out = new StringBuilder();
        for (java.util.Map.Entry<String, StringBuilder> e : byRes.entrySet()) {
            if (e.getValue().length() == 0) continue;
            out.append(out.length() > 0 ? "; " : "").append(e.getKey()).append(" a ").append(e.getValue()).append(" Hz");
        }
        return out.toString();
    }
}
