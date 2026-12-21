package com.tgvideo.app;

import android.app.Activity;
import android.os.Build;
import android.view.Display;
import android.view.Window;
import android.view.WindowManager;

import com.getcapacitor.JSObject;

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
 */
final class DisplayModeMatcher {
    // 23,976 frente a 24 es un 0,1 %: se acepta, pero se prefiere el exacto
    private static final float MAX_ERROR = 0.0015f;

    private boolean changed = false;
    private float lastFps = -1f;

    /**
     * Revisa el vídeo que empieza. Devuelve el evento para el log (o null si no hay nada nuevo que contar).
     * @param enabled si el usuario ha activado el ajuste; si no, solo informa (para diagnosticar tirones).
     */
    JSObject apply(Activity activity, float fps, int width, int height, boolean enabled) {
        if (activity == null || Build.VERSION.SDK_INT < 23) return null;
        if (fps <= 1f) return null;                               // el archivo no dice sus fps
        if (Math.abs(fps - lastFps) < 0.01f) return null;          // mismo vídeo / misma frecuencia
        lastFps = fps;

        Window window = activity.getWindow();
        Display display = activity.getWindowManager().getDefaultDisplay();
        if (window == null || display == null) return null;
        Display.Mode current = display.getMode();

        JSObject ev = new JSObject();
        ev.put("type", "videoOutput");
        ev.put("fps", Math.round(fps * 1000f) / 1000.0);
        ev.put("width", width);
        ev.put("height", height);
        ev.put("refreshBefore", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
        ev.put("enabled", enabled);
        ev.put("modes", describeModes(display.getSupportedModes(), current));

        float curErr = error(current.getRefreshRate(), fps);
        ev.put("matchesAlready", curErr <= MAX_ERROR);
        if (!enabled || curErr <= MAX_ERROR) {
            ev.put("switched", false);
            ev.put("refreshAfter", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
            return ev;
        }

        Display.Mode best = pick(display.getSupportedModes(), current, fps);
        if (best == null) {
            ev.put("switched", false);
            ev.put("reason", "la pantalla no tiene ningún modo a esa frecuencia");
            ev.put("refreshAfter", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
            return ev;
        }
        try {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.preferredDisplayModeId = best.getModeId();
            window.setAttributes(lp);
            changed = true;
            ev.put("switched", true);
            ev.put("refreshAfter", Math.round(best.getRefreshRate() * 1000f) / 1000.0);
        } catch (Exception e) {
            ev.put("switched", false);
            ev.put("reason", "Android no permitió el cambio: " + e.getMessage());
            ev.put("refreshAfter", Math.round(current.getRefreshRate() * 1000f) / 1000.0);
        }
        return ev;
    }

    /** Devuelve la pantalla a su modo normal (al cerrar el vídeo). */
    void restore(Activity activity) {
        lastFps = -1f;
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

    private static Display.Mode pick(Display.Mode[] modes, Display.Mode current, float fps) {
        if (modes == null) return null;
        Display.Mode best = null;
        float bestErr = Float.MAX_VALUE;
        int bestK = Integer.MAX_VALUE;
        for (Display.Mode m : modes) {
            if (m.getPhysicalWidth() != current.getPhysicalWidth()
                    || m.getPhysicalHeight() != current.getPhysicalHeight()) continue;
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

    private static String describeModes(Display.Mode[] modes, Display.Mode current) {
        if (modes == null) return "";
        StringBuilder sb = new StringBuilder();
        sb.append(current.getPhysicalWidth()).append('x').append(current.getPhysicalHeight()).append(" a");
        boolean any = false;
        for (Display.Mode m : modes) {
            if (m.getPhysicalWidth() != current.getPhysicalWidth()
                    || m.getPhysicalHeight() != current.getPhysicalHeight()) continue;
            sb.append(any ? ", " : " ").append(Math.round(m.getRefreshRate() * 1000f) / 1000.0).append(" Hz");
            any = true;
        }
        return sb.toString();
    }
}