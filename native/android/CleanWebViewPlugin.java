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
 * Métodos: open({ url, top, script, adHosts, blockImages }), setBounds({ top }),
 *          setCursor({ x, y, visible }), tap({ x, y }), close().
 * Evento: "loaded" { url } al terminar de cargar la página principal.
 * Coordenadas (top, x, y) en píxeles CSS de la app.
 */
@CapacitorPlugin(name = "CleanWebViewPlugin")
public class CleanWebViewPlugin extends Plugin {
    private static final String TAG = "TGVideoCleanView";
    private static final long REINJECT_MS = 2000;
    private static final int CURSOR_DP = 26;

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
        getActivity().runOnUiThread(() -> {
            View c = cursorView;
            if (c != null) {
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
                    float d = density();
                    int[] webScreen = new int[2];
                    int[] targetScreen = new int[2];
                    getBridge().getWebView().getLocationOnScreen(webScreen);
                    target.getLocationOnScreen(targetScreen);
                    float lx = (float) (x * d) + webScreen[0] - targetScreen[0];
                    float ly = (float) (y * d) + webScreen[1] - targetScreen[1];
                    long t = SystemClock.uptimeMillis();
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

        // Puntero para el mando (oculto hasta que se mueve)
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(0x55FFFFFF);
        ring.setStroke((int) Math.max(2, 2.5f * density()), Color.WHITE);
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
            // En la página principal no se permite saltar a otro sitio (redirecciones publicitarias)
            if (request.isForMainFrame()) return !isSameSite(uri.getHost());
            return false;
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
            return false; // sin ventanas emergentes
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
        if (host == null || pageHost.isEmpty()) return false;
        String h = host.toLowerCase(Locale.ROOT);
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
