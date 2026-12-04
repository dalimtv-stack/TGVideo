package com.tgvideo.app;

import android.annotation.SuppressLint;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.SystemClock;
import android.util.Log;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Plugin Capacitor "CleanWebViewPlugin" (APK).
 *
 * Visor nativo para webs de retransmisión cuando no se ha podido extraer la señal directa.
 * A diferencia de un <iframe> dentro de la app, aquí SÍ se puede limpiar la web por dentro:
 *  - El script limpiador (lo envía JavaScript, ver src/sports/adShield.js) se inyecta al inicio
 *    de CADA marco, incluidos los iframes de otros dominios donde suele estar el reproductor
 *    (androidx.webkit DOCUMENT_START_SCRIPT; si el WebView es antiguo, se inyecta en la página
 *    principal periódicamente).
 *  - Bloqueo de dominios publicitarios en todas las peticiones, de imágenes de red (opcional),
 *    de ventanas emergentes, diálogos y redirecciones a otros sitios.
 *  - Puntero dibujado encima del visor para el mando a distancia (setCursor / tap).
 *
 *  - Saltos a otro dominio y ventanas nuevas SOLO si los provoca una pulsación del usuario (tap con el
 *    puntero): muchas webs abren el reproductor en otro dominio tras pulsar un botón. Antes se bloqueaba
 *    todo y el botón no hacía nada. Las redirecciones automáticas a otros sitios siguen bloqueadas.
 *  - Desplazamiento por arrastre táctil simulado (scroll) para el "modo desplazamiento" del mando.
 *
 * Métodos: open({ url, top, script, adHosts, blockImages }), setBounds({ top }),
 *          setCursor({ x, y, visible, scroll }), tap({ x, y }), scroll({ x, y, dx, dy }),
 *          goBack(), close().
 * Eventos: "loaded" { url } al terminar de cargar la página principal;
 *          "navigated" { url, canGoBack } al cambiar de página.
 * Coordenadas (top, x, y) en píxeles CSS de la app.
 */
@CapacitorPlugin(name = "CleanWebViewPlugin")
public class CleanWebViewPlugin extends Plugin {
    private static final String TAG = "TGVideoCleanView";
    private static final long REINJECT_MS = 2000;
    private static final int CURSOR_DP = 26;
    /** Tras un toque del usuario, ventana en la que se permiten saltos a otro dominio / ventanas nuevas. */
    private static final long USER_NAV_WINDOW_MS = 2500;
    /** Tras un salto permitido, las redirecciones automáticas que lo siguen también se permiten. */
    private static final long REDIRECT_WINDOW_MS = 6000;
    private static final int SCROLL_STEPS = 10;
    private static final long SCROLL_STEP_MS = 16;

    private final Handler main = new Handler(Looper.getMainLooper());

    private FrameLayout container;
    private WebView viewer;
    private View cursorView;
    private View customView;
    private ScriptHandler scriptHandler;
    private boolean docStartSupported = false;
    private volatile String script = "";
    private volatile String[] adHosts = new String[0];
    private volatile String pageHost = "";
    /** Dominios a los que el usuario ha ido pulsando (p. ej. el del reproductor externo). */
    private final java.util.Set<String> allowedSites = Collections.synchronizedSet(new java.util.HashSet<>());
    private volatile long lastTapAt = 0;
    private volatile long lastUserNavAt = 0;
    private GradientDrawable ringPointer;
    private GradientDrawable ringScroll;
    private double topCss = 0;

    private final Runnable reinjectRunnable = new Runnable() {
        @Override
        public void run() {
            WebView wv = viewer;
            if (wv == null || docStartSupported) return;
            injectNow(wv);
            main.postDelayed(this, REINJECT_MS);
        }
    };

    // ------------------------------------------------------------------ API

    @PluginMethod
    public void open(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || !url.matches("(?i)^https?://.+")) {
            call.reject("URL no válida", "INVALID_URL");
            return;
        }
        final double top = call.getDouble("top", 0.0);
        final String js = call.getString("script", "");
        final boolean blockImages = call.getBoolean("blockImages", false);
        final List<String> hosts = new ArrayList<>();
        try {
            JSArray arr = call.getArray("adHosts");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String h = arr.optString(i, "");
                    if (h != null && !h.isEmpty()) hosts.add(h.toLowerCase(Locale.ROOT));
                }
            }
        } catch (Throwable ignored) {}

        getActivity().runOnUiThread(() -> {
            try {
                destroyViewer();
                script = js == null ? "" : js;
                adHosts = hosts.toArray(new String[0]);
                pageHost = hostOf(url);
                allowedSites.clear();
                lastTapAt = 0;
                // La carga inicial cuenta como salto pedido por el usuario: así se siguen las redirecciones
                // del servidor de los acortadores (cutt.ly → web del partido en otro dominio). Antes se
                // bloqueaban y el visor se quedaba en negro.
                lastUserNavAt = SystemClock.uptimeMillis();
                topCss = top;
                createViewer(blockImages);
                viewer.loadUrl(url);
                call.resolve();
            } catch (Throwable t) {
                Log.e(TAG, "No se pudo abrir el visor", t);
                destroyViewer();
                call.reject("No se pudo abrir el visor: " + t.getMessage(), "VIEWER_ERROR");
            }
        });
    }

    @PluginMethod
    public void setBounds(PluginCall call) {
        final double top = call.getDouble("top", topCss);
        getActivity().runOnUiThread(() -> {
            topCss = top;
            layoutContainer();
            call.resolve();
        });
    }

    @PluginMethod
    public void setCursor(PluginCall call) {
        final double x = call.getDouble("x", 0.0);
        final double y = call.getDouble("y", 0.0);
        final boolean visible = call.getBoolean("visible", true);
        final boolean scroll = call.getBoolean("scroll", false);
        getActivity().runOnUiThread(() -> {
            View c = cursorView;
            if (c != null) {
                GradientDrawable want = scroll ? ringScroll : ringPointer;
                if (want != null && c.getBackground() != want) c.setBackground(want);
                float d = density();
                int[] web = webLocationInContent();
                float size = CURSOR_DP * d;
                c.setX((float) (web[0] + x * d - size / 2f));
                c.setY((float) (web[1] + y * d - size / 2f));
                c.setVisibility(visible ? View.VISIBLE : View.GONE);
                c.bringToFront();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void tap(PluginCall call) {
        final double x = call.getDouble("x", 0.0);
        final double y = call.getDouble("y", 0.0);
        getActivity().runOnUiThread(() -> {
            View target = customView != null ? customView : viewer;
            if (target != null) {
                try {
                    float[] p = toTarget(target, x, y);
                    float lx = p[0];
                    float ly = p[1];
                    long t = SystemClock.uptimeMillis();
                    lastTapAt = t;
                    MotionEvent down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, lx, ly, 0);
                    MotionEvent up = MotionEvent.obtain(t, t + 60, MotionEvent.ACTION_UP, lx, ly, 0);
                    down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                    up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                    target.dispatchTouchEvent(down);
                    target.dispatchTouchEvent(up);
                    down.recycle();
                    up.recycle();
                } catch (Throwable ignored) {}
            }
            call.resolve();
        });
    }

    /**
     * Desplaza la web arrastrando con un "dedo" simulado desde el puntero (dx/dy en píxeles CSS de la app;
     * dy > 0 baja la página). El arrastre llega al elemento que hay bajo el puntero, incluidos iframes de
     * otros dominios y listas con scroll propio, igual que en un móvil. Se hace en tiempo real (un evento
     * cada 16 ms) y con una pausa final para que no salga disparado (sin "fling").
     */
    @PluginMethod
    public void scroll(PluginCall call) {
        final double x = call.getDouble("x", 0.0);
        final double y = call.getDouble("y", 0.0);
        final double dx = call.getDouble("dx", 0.0);
        final double dy = call.getDouble("dy", 0.0);
        getActivity().runOnUiThread(() -> {
            final View target = customView != null ? customView : viewer;
            if (target == null || target.getWidth() <= 2 || target.getHeight() <= 2) { call.resolve(); return; }
            try {
                float d = density();
                float[] p = toTarget(target, x, y);
                int w = target.getWidth();
                int h = target.getHeight();
                float mx = (float) Math.min(Math.abs(dx * d), w * 0.8);
                float my = (float) Math.min(Math.abs(dy * d), h * 0.8);
                float ddx = dx >= 0 ? mx : -mx;
                float ddy = dy >= 0 ? my : -my;
                // El dedo va en sentido contrario al desplazamiento; se elige un inicio que deje sitio
                float sx = clamp(p[0], 2, w - 2);
                float sy = clamp(p[1], 2, h - 2);
                if (ddx > 0) sx = Math.max(sx, Math.min(w - 2, ddx + 2)); else if (ddx < 0) sx = Math.min(sx, Math.max(2, w - 2 + ddx));
                if (ddy > 0) sy = Math.max(sy, Math.min(h - 2, ddy + 2)); else if (ddy < 0) sy = Math.min(sy, Math.max(2, h - 2 + ddy));
                final float startX = sx;
                final float startY = sy;
                final float endX = clamp(sx - ddx, 1, w - 1);
                final float endY = clamp(sy - ddy, 1, h - 1);
                final long downTime = SystemClock.uptimeMillis();
                dispatchTouch(target, downTime, downTime, MotionEvent.ACTION_DOWN, startX, startY);
                for (int i = 1; i <= SCROLL_STEPS; i++) {
                    final float f = i / (float) SCROLL_STEPS;
                    main.postDelayed(() -> {
                        if (!isAttached(target)) return;
                        dispatchTouch(target, downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE,
                                startX + (endX - startX) * f, startY + (endY - startY) * f);
                    }, i * SCROLL_STEP_MS);
                }
                long holdAt = SCROLL_STEPS * SCROLL_STEP_MS + 110;
                main.postDelayed(() -> {
                    if (!isAttached(target)) return;
                    long t = SystemClock.uptimeMillis();
                    dispatchTouch(target, downTime, t, MotionEvent.ACTION_MOVE, endX, endY);
                    dispatchTouch(target, downTime, t + 8, MotionEvent.ACTION_UP, endX, endY);
                }, holdAt);
            } catch (Throwable t) {
                Log.w(TAG, "No se pudo desplazar la web", t);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void goBack(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject res = new JSObject();
            boolean ok = false;
            try {
                if (viewer != null && viewer.canGoBack()) { viewer.goBack(); ok = true; }
            } catch (Throwable ignored) {}
            res.put("ok", ok);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void close(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            destroyViewer();
            call.resolve();
        });
    }

    // ------------------------------------------------------------------ Visor

    private float density() {
        return getContext().getResources().getDisplayMetrics().density;
    }

    /** Coordenadas CSS de la app → píxeles locales de la vista destino (visor o pantalla completa). */
    private float[] toTarget(View target, double x, double y) {
        float d = density();
        int[] webScreen = new int[2];
        int[] targetScreen = new int[2];
        getBridge().getWebView().getLocationOnScreen(webScreen);
        target.getLocationOnScreen(targetScreen);
        return new float[]{
                (float) (x * d) + webScreen[0] - targetScreen[0],
                (float) (y * d) + webScreen[1] - targetScreen[1]};
    }

    private static float clamp(float v, float min, float max) {
        return Math.max(min, Math.min(max, v));
    }

    private boolean isAttached(View v) {
        return v != null && v.getParent() != null && (v == viewer || v == customView);
    }

    private static void dispatchTouch(View target, long downTime, long eventTime, int action, float x, float y) {
        MotionEvent ev = MotionEvent.obtain(downTime, eventTime, action, x, y, 0);
        ev.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        try { target.dispatchTouchEvent(ev); } catch (Throwable ignored) {}
        ev.recycle();
    }

    /** true si hace poco hubo un toque del usuario (los saltos de dominio y ventanas los provoca él). */
    private boolean recentUserTap() {
        return lastTapAt > 0 && SystemClock.uptimeMillis() - lastTapAt < USER_NAV_WINDOW_MS;
    }

    private void allowSite(String host) {
        if (host == null || host.isEmpty()) return;
        allowedSites.add(baseDomain(host.toLowerCase(Locale.ROOT)));
        lastUserNavAt = SystemClock.uptimeMillis();
    }

    private ViewGroup contentRoot() {
        return getActivity().findViewById(android.R.id.content);
    }

    /** Posición del WebView de la app dentro del contenedor raíz (por si hay barras del sistema). */
    private int[] webLocationInContent() {
        int[] web = new int[2];
        int[] root = new int[2];
        try {
            getBridge().getWebView().getLocationOnScreen(web);
            contentRoot().getLocationOnScreen(root);
        } catch (Throwable ignored) {}
        return new int[]{web[0] - root[0], web[1] - root[1]};
    }

    private void layoutContainer() {
        if (container == null) return;
        WebView appView = getBridge().getWebView();
        int[] web = webLocationInContent();
        int topPx = (int) Math.ceil(topCss * density());
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                appView.getWidth() > 0 ? appView.getWidth() : ViewGroup.LayoutParams.MATCH_PARENT,
                appView.getHeight() > 0 ? Math.max(1, appView.getHeight() - topPx) : ViewGroup.LayoutParams.MATCH_PARENT);
        lp.leftMargin = web[0];
        lp.topMargin = web[1] + topPx;
        container.setLayoutParams(lp);
    }

    @SuppressLint({"SetJavaScriptEnabled", "ClickableViewAccessibility"})
    private void createViewer(boolean blockImages) {
        ViewGroup root = contentRoot();

        container = new FrameLayout(getActivity());
        container.setBackgroundColor(Color.BLACK);
        // Sin foco: las teclas del mando siguen llegando a la app (puntero, VOLVER, modo)
        container.setFocusable(false);
        container.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);

        WebView wv = new WebView(getActivity());
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(true); // onCreateWindow se invoca y lo rechazamos
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBlockNetworkImage(blockImages);
        s.setUserAgentString(s.getUserAgentString().replace("; wv", ""));

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setFocusable(false);
        wv.setFocusableInTouchMode(false);
        wv.setBackgroundColor(Color.BLACK);
        wv.setWebViewClient(new ViewerClient());
        wv.setWebChromeClient(new ViewerChromeClient());

        docStartSupported = false;
        if (script != null && !script.isEmpty()) {
            try {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                    scriptHandler = WebViewCompat.addDocumentStartJavaScript(wv, script, Collections.singleton("*"));
                    docStartSupported = true;
                }
            } catch (Throwable t) {
                Log.w(TAG, "DOCUMENT_START_SCRIPT no disponible; se usará inyección periódica", t);
                docStartSupported = false;
            }
        }

        container.addView(wv, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(container);
        viewer = wv;
        layoutContainer();

        // Puntero para el mando (oculto hasta que se mueve). En modo desplazamiento cambia a azul.
        int stroke = (int) Math.max(2, 2.5f * density());
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(0x55FFFFFF);
        ring.setStroke(stroke, Color.WHITE);
        GradientDrawable ringS = new GradientDrawable();
        ringS.setShape(GradientDrawable.RECTANGLE);
        ringS.setCornerRadius(6f * density());
        ringS.setColor(0x6638BDF8);
        ringS.setStroke(stroke, 0xFF38BDF8);
        ringPointer = ring;
        ringScroll = ringS;
        View c = new View(getActivity());
        c.setBackground(ring);
        c.setFocusable(false);
        c.setClickable(false);
        c.setVisibility(View.GONE);
        int size = (int) (CURSOR_DP * density());
        root.addView(c, new FrameLayout.LayoutParams(size, size));
        c.setElevation(40f);
        cursorView = c;

        wv.onResume();
        if (!docStartSupported && script != null && !script.isEmpty()) {
            main.postDelayed(reinjectRunnable, REINJECT_MS);
        }
    }

    private void injectNow(WebView wv) {
        if (wv == null || script == null || script.isEmpty()) return;
        try { wv.evaluateJavascript(script, null); } catch (Throwable ignored) {}
    }

    private void destroyViewer() {
        main.removeCallbacks(reinjectRunnable);
        ViewGroup root = null;
        try { root = contentRoot(); } catch (Throwable ignored) {}
        if (customView != null && root != null) {
            try { root.removeView(customView); } catch (Throwable ignored) {}
        }
        customView = null;
        if (cursorView != null && root != null) {
            try { root.removeView(cursorView); } catch (Throwable ignored) {}
        }
        cursorView = null;
        if (scriptHandler != null) {
            try { scriptHandler.remove(); } catch (Throwable ignored) {}
        }
        scriptHandler = null;
        final WebView wv = viewer;
        viewer = null;
        if (wv != null) {
            try {
                wv.setWebViewClient(new WebViewClient());
                wv.setWebChromeClient(new WebChromeClient());
                wv.stopLoading();
                wv.loadUrl("about:blank");
                wv.onPause();
                ViewGroup parent = (ViewGroup) wv.getParent();
                if (parent != null) parent.removeView(wv);
                wv.destroy();
            } catch (Throwable t) {
                Log.w(TAG, "Error al destruir el visor", t);
            }
        }
        if (container != null && root != null) {
            try { root.removeView(container); } catch (Throwable ignored) {}
        }
        container = null;
    }

    // ------------------------------------------------------------------ Clientes

    private class ViewerClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isAdUrl(uri)) return emptyResponse();
            return null;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) return true; // intent://, market://...
            if (isAdUrl(uri)) return true;
            if (!request.isForMainFrame()) return false;
            if (isSameSite(uri.getHost())) return false;
            // Otro sitio: solo si lo ha pedido el usuario (botón "Ver partido", reproductor externo…)
            // o es la redirección inmediata de un salto que sí pidió. El resto (publicidad) se bloquea.
            boolean byUser = request.hasGesture() || recentUserTap();
            boolean followUp = request.isRedirect() && lastUserNavAt > 0
                    && SystemClock.uptimeMillis() - lastUserNavAt < REDIRECT_WINDOW_MS;
            if (byUser || followUp) {
                allowSite(uri.getHost());
                return false;
            }
            Log.i(TAG, "Salto a otro sitio bloqueado (sin pulsación): " + uri);
            return true;
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            JSObject ev = new JSObject();
            ev.put("url", url);
            ev.put("canGoBack", view.canGoBack());
            notifyListeners("navigated", ev);
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (!docStartSupported) injectNow(view);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!docStartSupported) injectNow(view);
            JSObject ev = new JSObject();
            ev.put("url", url);
            notifyListeners("loaded", ev);
        }
    }

    private class ViewerChromeClient extends WebChromeClient {
        private CustomViewCallback customCallback;

        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            // Ventanas emergentes automáticas: bloqueadas. Si la pide el usuario (p. ej. el botón que abre el
            // reproductor en otra web), se captura su dirección y se abre en este mismo visor.
            if (!(isUserGesture || recentUserTap()) || viewer == null) return false;
            try {
                final WebView catcher = new WebView(getActivity());
                final boolean[] done = {false};
                catcher.setWebViewClient(new WebViewClient() {
                    private void take(WebView v, String u) {
                        if (done[0]) return;
                        if (u == null || u.isEmpty() || u.startsWith("about:")) return;
                        done[0] = true;
                        Uri uri = Uri.parse(u);
                        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                        if ((scheme.equals("http") || scheme.equals("https")) && !isAdUrl(uri) && viewer != null) {
                            allowSite(uri.getHost());
                            viewer.loadUrl(u);
                        } else {
                            Log.i(TAG, "Ventana nueva descartada: " + u);
                        }
                        main.post(() -> { try { v.stopLoading(); v.destroy(); } catch (Throwable ignored) {} });
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        take(v, req.getUrl().toString());
                        return true;
                    }

                    @Override
                    public void onPageStarted(WebView v, String u, Bitmap favicon) {
                        take(v, u);
                    }
                });
                // Si la ventana no llega a navegar, se libera igualmente
                main.postDelayed(() -> { if (!done[0]) { done[0] = true; try { catcher.destroy(); } catch (Throwable ignored) {} } }, 8000);
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(catcher);
                resultMsg.sendToTarget();
                return true;
            } catch (Throwable t) {
                Log.w(TAG, "No se pudo abrir la ventana pedida", t);
                return false;
            }
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            // Pantalla completa pedida por el reproductor
            ViewGroup root = contentRoot();
            if (customView != null) { callback.onCustomViewHidden(); return; }
            customView = view;
            customCallback = callback;
            view.setBackgroundColor(Color.BLACK);
            root.addView(view, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            if (cursorView != null) cursorView.bringToFront();
        }

        @Override
        public void onHideCustomView() {
            if (customView != null) {
                try { contentRoot().removeView(customView); } catch (Throwable ignored) {}
            }
            customView = null;
            if (customCallback != null) {
                try { customCallback.onCustomViewHidden(); } catch (Throwable ignored) {}
            }
            customCallback = null;
        }

        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            result.cancel();
            return true;
        }

        @Override
        public boolean onJsBeforeUnload(WebView view, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }
    }

    // ------------------------------------------------------------------ Utilidades

    private boolean isAdUrl(Uri uri) {
        String full = uri.toString().toLowerCase(Locale.ROOT);
        for (String ad : adHosts) {
            if (full.contains(ad)) return true;
        }
        return false;
    }

    private boolean isSameSite(String host) {
        if (host == null) return false;
        if (pageHost.isEmpty()) return allowedSites.contains(baseDomain(host.toLowerCase(Locale.ROOT)));
        String h = host.toLowerCase(Locale.ROOT);
        if (allowedSites.contains(baseDomain(h))) return true;
        return h.equals(pageHost) || baseDomain(h).equals(baseDomain(pageHost));
    }

    private static String baseDomain(String host) {
        String[] p = host.split("\\.");
        if (p.length <= 2) return host;
        return p[p.length - 2] + "." + p[p.length - 1];
    }

    private static String hostOf(String url) {
        String h = Uri.parse(url).getHost();
        return h == null ? "" : h.toLowerCase(Locale.ROOT);
    }

    private static WebResourceResponse emptyResponse() {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        return new WebResourceResponse("text/plain", "utf-8", 204, "No Content", h, new ByteArrayInputStream(new byte[0]));
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        try { destroyViewer(); } catch (Throwable ignored) {}
    }
}
