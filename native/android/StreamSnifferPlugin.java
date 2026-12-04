package com.tgvideo.app;

import android.annotation.SuppressLint;
import android.graphics.Bitmap;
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
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Plugin Capacitor "StreamSnifferPlugin".
 *
 * Carga una página web de retransmisión en un WebView oculto (fuera de pantalla, sin foco),
 * intercepta el tráfico de red con shouldInterceptRequest y captura la URL real del stream
 * (.m3u8 / .mp4) junto con las cabeceras necesarias (Referer, Origin, User-Agent, Cookie).
 * Devuelve { url, mime, headers, pageUrl } a JavaScript para reproducirlo con ExoPlayer.
 *
 * Protecciones: sin ventanas emergentes, sin navegación fuera del sitio, bloqueo de dominios
 * publicitarios, diálogos JS cancelados y tiempo máximo de espera.
 *
 * Métodos: resolve({ url, timeoutMs?, userAgent?, blockCaptured? }) y cancel().
 *
 * Además lee listados de partidos montados con JavaScript (Nuxt/Vue/React): scrapeLinks({ url, timeoutMs? })
 * carga la web en otro WebView oculto, espera a que el listado deje de crecer y devuelve todos los enlaces
 * { href, text, group, live } para que TGVideo muestre los partidos con su propia interfaz. cancelScrape().
 */
@CapacitorPlugin(name = "StreamSnifferPlugin")
public class StreamSnifferPlugin extends Plugin {
    private static final String TAG = "TGVideoSniffer";

    // El WebView se lay-outea a tamaño real (los reproductores web suelen no arrancar a 1x1)
    // pero se coloca completamente fuera de pantalla.
    private static final int VIEW_W = 1280;
    private static final int VIEW_H = 720;
    private static final long SETTLE_MS = 700;   // ventana para elegir el mejor candidato
    private static final long TICK_MS = 1000;    // ciclo de inyección de JS / toques simulados

    private static final String[] AD_HOSTS = {
            "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google",
            "adnxs.com", "adsterra.com", "popads.net", "popcash.net", "propellerads.com",
            "exoclick.com", "exosrv.com", "juicyads.com", "trafficjunky.com", "clickadu.com",
            "hilltopads.net", "onclickads.net", "adcash.com", "mgid.com", "taboola.com",
            "outbrain.com", "revcontent.com", "adsco.re", "a-ads.com", "richads.com",
            "monetag.com", "admaven.com", "histats.com", "google-analytics.com", "yandex.ru/ads",
            "pushwhy.com", "pubadx.one", "profitablegatecpm.com", "highperformanceformat.com"
    };
    private static final String[] AD_PATHS = {"/ads/", "/adserver", "popunder", "/popads"};

    // Script que se re-inyecta cada segundo en la página principal (idempotente).
    private static final String HELPER_JS =
            "(function(){"
            + "try{window.open=function(){return null;};}catch(e){}"
            + "try{document.querySelectorAll('video,audio').forEach(function(m){try{m.muted=true;m.volume=0;"
            + "if(m.paused){var p=m.play();if(p&&p.catch)p.catch(function(){});}"
            + "var s=m.currentSrc||m.src;if(s&&s.indexOf('http')===0&&window.TGSniff)TGSniff.report(String(s));}catch(e){}});}catch(e){}"
            + "try{['.vjs-big-play-button','.jw-icon-display','.jw-display-icon-container','.plyr__control--overlaid',"
            + "'.fp-play','.mejs__overlay-button','.play-button','.btn-play','[aria-label=Play]','[title=Play]']"
            + ".forEach(function(s){document.querySelectorAll(s).forEach(function(el){"
            + "if(el.__tgClicked)return;el.__tgClicked=true;try{el.click();}catch(e){}});});}catch(e){}"
            + "try{var w=window.innerWidth,h=window.innerHeight;"
            + "document.querySelectorAll('div,section,aside,a,ins').forEach(function(el){try{"
            + "var cs=getComputedStyle(el);if(cs.position!=='fixed'&&cs.position!=='absolute')return;"
            + "var r=el.getBoundingClientRect();if(r.width<w*0.8||r.height<h*0.8)return;"
            + "if(el.querySelector('video,iframe,canvas,[class*=play]'))return;"
            + "var z=parseInt(cs.zIndex,10);if(!(z>100))return;"
            + "el.style.setProperty('display','none','important');}catch(e){}});}catch(e){}"
            + "})();";

    private static class Candidate {
        String url;
        String mime;
        int score;
        Map<String, String> headers = new HashMap<>();
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();
    private final List<Candidate> candidates = new ArrayList<>();

    private WebView sniffView;
    private PluginCall pendingCall;
    private volatile boolean done = true;
    private volatile String currentPageUrl = "";
    private volatile String userAgent = "";
    private volatile boolean blockCaptured = true;
    private String pageHost = "";
    // Momento en que se abrió la página (las redirecciones del servidor de los primeros segundos se siguen)
    private volatile long startedAt = 0;
    private static final long INITIAL_REDIRECT_MS = 8000;
    private boolean settleScheduled = false;
    private int tickCount = 0;

    private final Runnable timeoutRunnable = () -> finishError("TIMEOUT", "No se encontró ninguna señal a tiempo");

    private final Runnable settleRunnable = () -> {
        Candidate best = null;
        synchronized (lock) {
            for (Candidate c : candidates) {
                if (best == null || c.score > best.score) best = c;
            }
        }
        if (best != null) finishOk(best);
    };

    private final Runnable tickRunnable = new Runnable() {
        @Override
        public void run() {
            if (done || sniffView == null) return;
            tickCount++;
            try {
                sniffView.evaluateJavascript(HELPER_JS, null);
            } catch (Throwable ignored) {}
            // Toques reales en el centro: activan reproductores dentro de iframes de otro origen
            if (tickCount == 2 || tickCount == 5 || tickCount == 8 || tickCount == 11 || tickCount == 14) {
                simulateTap();
            }
            main.postDelayed(this, TICK_MS);
        }
    };

    // ------------------------------------------------------------------ API

    @PluginMethod
    public void resolve(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || !url.matches("(?i)^https?://.+")) {
            call.reject("URL no válida", "INVALID_URL");
            return;
        }
        final int timeoutMs = Math.max(3000, Math.min(60000, call.getInt("timeoutMs", 15000)));
        final String ua = call.getString("userAgent", "");
        final boolean block = call.getBoolean("blockCaptured", true);
        getActivity().runOnUiThread(() -> startSniffing(call, url, timeoutMs, ua, block));
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            finishError("CANCELLED", "Cancelado");
            call.resolve();
        });
    }

    // ------------------------------------------------------------------ Ciclo de vida

    private void startSniffing(PluginCall call, String url, int timeoutMs, String ua, boolean block) {
        if (pendingCall != null) {
            finishError("REPLACED", "Sustituido por otra petición");
        }
        synchronized (lock) {
            candidates.clear();
        }
        done = false;
        settleScheduled = false;
        tickCount = 0;
        blockCaptured = block;
        currentPageUrl = url;
        pageHost = hostOf(url);
        pendingCall = call;

        try {
            createWebView(ua);
        } catch (Throwable t) {
            Log.e(TAG, "No se pudo crear el WebView", t);
            finishError("WEBVIEW_ERROR", "No se pudo iniciar el WebView: " + t.getMessage());
            return;
        }

        main.postDelayed(timeoutRunnable, timeoutMs);
        main.postDelayed(tickRunnable, TICK_MS);
        startedAt = android.os.SystemClock.uptimeMillis();
        sniffView.loadUrl(url);
        Log.i(TAG, "Buscando señal en " + url);
    }

    private void finishOk(Candidate c) {
        if (done) return;
        done = true;
        PluginCall call = pendingCall;
        pendingCall = null;
        stopTimers();

        JSObject headers = new JSObject();
        for (Map.Entry<String, String> e : c.headers.entrySet()) {
            if (e.getValue() != null && !e.getValue().isEmpty()) headers.put(e.getKey(), e.getValue());
        }
        JSObject res = new JSObject();
        res.put("url", c.url);
        res.put("mime", c.mime);
        res.put("headers", headers);
        res.put("pageUrl", currentPageUrl);
        destroyWebView();
        Log.i(TAG, "Señal capturada: " + c.url);
        if (call != null) call.resolve(res);
    }

    private void finishError(String code, String message) {
        PluginCall call = pendingCall;
        pendingCall = null;
        boolean wasDone = done;
        done = true;
        stopTimers();
        destroyWebView();
        if (call != null && !wasDone) {
            Log.w(TAG, "Sin señal: " + code + " - " + message);
            call.reject(message, code);
        } else if (call != null) {
            call.reject(message, code);
        }
    }

    private void stopTimers() {
        main.removeCallbacks(timeoutRunnable);
        main.removeCallbacks(settleRunnable);
        main.removeCallbacks(tickRunnable);
    }

    // ------------------------------------------------------------------ WebView oculto

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface", "ClickableViewAccessibility"})
    private void createWebView(String customUa) {
        WebView wv = new WebView(getActivity());

        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(true); // así onCreateWindow se invoca y lo rechazamos
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setBlockNetworkImage(true);
        if (customUa != null && !customUa.trim().isEmpty()) {
            s.setUserAgentString(customUa.trim());
        } else {
            // Quita el marcador "; wv" para que las webs no detecten un WebView
            s.setUserAgentString(s.getUserAgentString().replace("; wv", ""));
        }
        userAgent = s.getUserAgentString();

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.addJavascriptInterface(new SnifferBridge(), "TGSniff");
        wv.setWebViewClient(new SnifferClient());
        wv.setWebChromeClient(new SnifferChromeClient());

        // Sin foco: no debe interferir con el mando a distancia
        wv.setFocusable(false);
        wv.setFocusableInTouchMode(false);
        wv.setClickable(false);
        wv.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        wv.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(VIEW_W, VIEW_H);
        lp.leftMargin = -(VIEW_W + 200);
        lp.topMargin = 0;
        ViewGroup content = getActivity().findViewById(android.R.id.content);
        content.addView(wv, lp);
        wv.onResume();
        sniffView = wv;
    }

    private void destroyWebView() {
        final WebView wv = sniffView;
        sniffView = null;
        if (wv == null) return;
        try {
            wv.setWebViewClient(new WebViewClient());
            wv.setWebChromeClient(new WebChromeClient());
            wv.stopLoading();
            wv.loadUrl("about:blank");
            wv.onPause();
            wv.removeJavascriptInterface("TGSniff");
            ViewGroup parent = (ViewGroup) wv.getParent();
            if (parent != null) parent.removeView(wv);
            wv.destroy();
        } catch (Throwable t) {
            Log.w(TAG, "Error al destruir el WebView", t);
        }
    }

    private void simulateTap() {
        WebView wv = sniffView;
        if (wv == null) return;
        try {
            long t = SystemClock.uptimeMillis();
            float x = VIEW_W / 2f;
            float y = VIEW_H / 2f;
            MotionEvent down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, y, 0);
            MotionEvent up = MotionEvent.obtain(t, t + 60, MotionEvent.ACTION_UP, x, y, 0);
            down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            wv.dispatchTouchEvent(down);
            wv.dispatchTouchEvent(up);
            down.recycle();
            up.recycle();
        } catch (Throwable ignored) {}
    }

    // ------------------------------------------------------------------ Clientes del WebView

    private class SnifferClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (done) return null;
            Uri uri = request.getUrl();
            String u = uri.toString();

            if (isAdUrl(uri)) return emptyResponse();

            if (isMediaUrl(u)) {
                onCandidate(u, request.getRequestHeaders());
                // Se bloquea la petición del WebView para no "gastar" tokens de un solo uso
                if (blockCaptured) return emptyResponse();
            }
            return null;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) return true;
            if (isAdUrl(uri)) return true;
            // Redirección del servidor nada más abrir (acortadores tipo cutt.ly → web del partido):
            // se sigue y la web de destino pasa a ser el sitio original.
            if (request.isForMainFrame() && android.os.Build.VERSION.SDK_INT >= 24 && request.isRedirect()
                    && android.os.SystemClock.uptimeMillis() - startedAt < INITIAL_REDIRECT_MS) {
                if (uri.getHost() != null) pageHost = uri.getHost().toLowerCase(Locale.ROOT);
                return false;
            }
            // Bloquea cualquier otro salto fuera del sitio original (redirecciones publicitarias)
            return !isSameSite(uri.getHost());
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (url != null && url.startsWith("http")) currentPageUrl = url;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (done) return;
            try {
                view.evaluateJavascript(HELPER_JS, null);
            } catch (Throwable ignored) {}
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request != null && request.isForMainFrame() && !done) {
                finishError("LOAD_ERROR", "No se pudo cargar la página (" + error.getDescription() + ")");
            }
        }
    }

    private class SnifferChromeClient extends WebChromeClient {
        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            return false; // sin popups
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

    /** Canal JS → Java (solo recibe URLs de medios como texto). */
    private class SnifferBridge {
        @JavascriptInterface
        public void report(String u) {
            if (done || u == null) return;
            if (!u.regionMatches(true, 0, "http", 0, 4)) return;
            if (isMediaUrl(u) && !isAdUrl(Uri.parse(u))) onCandidate(u, null);
        }
    }

    // ------------------------------------------------------------------ Candidatos

    private void onCandidate(String url, Map<String, String> reqHeaders) {
        if (done) return;
        Candidate c = new Candidate();
        c.url = url;
        boolean isHls = url.toLowerCase(Locale.ROOT).contains(".m3u8");
        c.mime = isHls ? "application/x-mpegURL" : "video/mp4";
        c.score = isHls ? 3 : 1;

        String referer = headerValue(reqHeaders, "Referer");
        if (referer.isEmpty()) referer = currentPageUrl;
        String origin = headerValue(reqHeaders, "Origin");
        if (origin.isEmpty() && !referer.isEmpty()) {
            Uri r = Uri.parse(referer);
            if (r.getScheme() != null && r.getHost() != null) origin = r.getScheme() + "://" + r.getHost();
        }
        String cookie = headerValue(reqHeaders, "Cookie");
        if (cookie.isEmpty()) {
            try {
                String fromJar = CookieManager.getInstance().getCookie(url);
                if (fromJar != null) cookie = fromJar;
            } catch (Throwable ignored) {}
        }
        if (!referer.isEmpty()) c.headers.put("Referer", referer);
        if (!origin.isEmpty()) c.headers.put("Origin", origin);
        if (!userAgent.isEmpty()) c.headers.put("User-Agent", userAgent);
        if (!cookie.isEmpty()) c.headers.put("Cookie", cookie);

        synchronized (lock) {
            for (Candidate e : candidates) {
                if (e.url.equals(url)) return;
            }
            candidates.add(c);
            if (!settleScheduled) {
                settleScheduled = true;
                main.postDelayed(settleRunnable, SETTLE_MS);
            }
        }
    }

    private static String headerValue(Map<String, String> headers, String name) {
        if (headers == null) return "";
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name) && e.getValue() != null) return e.getValue();
        }
        return "";
    }

    // ------------------------------------------------------------------ Utilidades

    private static boolean isMediaUrl(String url) {
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.contains(".m3u8")) return true;
        int q = lower.indexOf('?');
        String path = q >= 0 ? lower.substring(0, q) : lower;
        return path.endsWith(".mp4");
    }

    private static boolean isAdUrl(Uri uri) {
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        for (String ad : AD_HOSTS) {
            if (host.contains(ad)) return true;
        }
        String path = uri.getPath() == null ? "" : uri.getPath().toLowerCase(Locale.ROOT);
        for (String p : AD_PATHS) {
            if (path.contains(p)) return true;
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

    // ------------------------------------------------------------------ Lectura de listados (scrapeLinks)

    // Recoge todos los enlaces de la página ya renderizada. El filtrado (qué es un partido) se hace en JS
    // (src/sports/webListing.js) para poder ajustarlo sin recompilar la APK.
    private static final String LINKS_JS =
            "(function(){try{var out=[],seen={};var as=document.querySelectorAll('a[href]');"
            + "for(var i=0;i<as.length&&out.length<800;i++){var a=as[i];var h=a.href;"
            + "if(!h||h.indexOf('http')!==0||seen[h])continue;seen[h]=1;"
            + "var t=(a.innerText||a.textContent||'').replace(/\\s+/g,' ').trim().slice(0,240);"
            + "var p=a.previousElementSibling;var g=p?(p.innerText||p.textContent||'').replace(/\\s+/g,' ').trim().slice(0,140):'';"
            + "var live=false;try{live=!!a.querySelector('img[src*=\"live\"],[class*=\"live\"],[class*=\"ongoing\"]');}catch(e){}"
            + "out.push({href:h,text:t,group:g,live:live});}return out;}catch(e){return [];}})()";

    private WebView scrapeView;
    private PluginCall scrapeCall;
    private boolean scrapeLoaded = false;
    private int scrapeTicks = 0;
    private int scrapeLastCount = -1;
    private int scrapeStable = 0;
    private String scrapeHost = "";
    private JSArray scrapeBest = null;
    private int scrapeBestMatches = -1;
    private java.util.regex.Pattern scrapeMatch = null;   // enlaces que cuentan como "partido" (lo decide JS)
    private String scrapeFinalUrl = "";

    private final Runnable scrapeTimeoutRunnable = () -> finishScrape(true);

    private final Runnable scrapeTickRunnable = new Runnable() {
        @Override
        public void run() {
            if (scrapeView == null) return;
            scrapeTicks++;
            try {
                scrapeView.evaluateJavascript(LINKS_JS, value -> onScrapeResult(value));
            } catch (Throwable ignored) {}
            main.postDelayed(this, TICK_MS);
        }
    };

    @PluginMethod
    public void scrapeLinks(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || !url.matches("(?i)^https?://.+")) {
            call.reject("URL no válida", "INVALID_URL");
            return;
        }
        final int timeoutMs = Math.max(4000, Math.min(45000, call.getInt("timeoutMs", 14000)));
        final String pattern = call.getString("matchPattern", "");
        getActivity().runOnUiThread(() -> startScrape(call, url, timeoutMs, pattern));
    }

    @PluginMethod
    public void cancelScrape(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            PluginCall c = scrapeCall;
            scrapeCall = null;
            stopScrape();
            if (c != null) c.reject("Cancelado", "CANCELLED");
            call.resolve();
        });
    }

    private void startScrape(PluginCall call, String url, int timeoutMs, String pattern) {
        if (scrapeCall != null) {
            PluginCall old = scrapeCall;
            scrapeCall = null;
            old.reject("Sustituido por otra petición", "REPLACED");
        }
        stopScrape();
        scrapeCall = call;
        scrapeLoaded = false;
        scrapeTicks = 0;
        scrapeLastCount = -1;
        scrapeStable = 0;
        scrapeBest = null;
        scrapeBestMatches = -1;
        scrapeFinalUrl = url;
        scrapeMatch = null;
        if (pattern != null && !pattern.isEmpty()) {
            try { scrapeMatch = java.util.regex.Pattern.compile(pattern, java.util.regex.Pattern.CASE_INSENSITIVE); }
            catch (Throwable t) { Log.w(TAG, "Patrón de partidos no válido: " + pattern); }
        }
        scrapeHost = hostOf(url);
        try {
            scrapeView = createScrapeView();
        } catch (Throwable t) {
            scrapeCall = null;
            call.reject("No se pudo iniciar el WebView: " + t.getMessage(), "WEBVIEW_ERROR");
            return;
        }
        main.postDelayed(scrapeTimeoutRunnable, timeoutMs);
        main.postDelayed(scrapeTickRunnable, TICK_MS);
        scrapeView.loadUrl(url);
        Log.i(TAG, "Leyendo listado " + url);
    }

    private void onScrapeResult(String value) {
        if (scrapeView == null || scrapeCall == null) return;
        JSArray arr;
        try {
            arr = new JSArray(value == null || "null".equals(value) ? "[]" : value);
        } catch (Throwable t) {
            return;
        }
        // Con patrón: se cuentan solo los enlaces de partidos. Así no se da por terminada la lectura cuando
        // solo está el menú de la web y los partidos aún no han llegado (Nuxt/Vue los cargan después).
        int n = scrapeMatch != null ? countMatches(arr) : arr.length();
        if (scrapeBest == null || n >= scrapeBestMatches) { scrapeBest = arr; scrapeBestMatches = n; }
        if (n > 0 && n == scrapeLastCount) scrapeStable++;
        else scrapeStable = 0;
        scrapeLastCount = n;
        Log.i(TAG, "Listado: " + arr.length() + " enlaces, " + n + (scrapeMatch != null ? " de partidos" : "") + " (s" + scrapeTicks + ")");
        boolean enough = scrapeMatch == null || n >= 2;
        if (scrapeLoaded && enough && scrapeTicks >= 3 && scrapeStable >= 2) finishScrape(false);
    }

    private int countMatches(JSArray arr) {
        int c = 0;
        for (int i = 0; i < arr.length(); i++) {
            try {
                Object o = arr.get(i);
                String h = o instanceof org.json.JSONObject ? ((org.json.JSONObject) o).optString("href", "") : "";
                if (scrapeMatch.matcher(h).find()) c++;
            } catch (Throwable ignored) {}
        }
        return c;
    }

    private void finishScrape(boolean timedOut) {
        PluginCall call = scrapeCall;
        scrapeCall = null;
        JSArray links = scrapeBest != null ? scrapeBest : new JSArray();
        stopScrape();
        if (call == null) return;
        Log.i(TAG, "Listado leído: " + links.length() + " enlaces" + (timedOut ? " (tiempo agotado)" : ""));
        JSObject res = new JSObject();
        res.put("links", links);
        res.put("timedOut", timedOut);
        res.put("finalUrl", scrapeFinalUrl);
        res.put("matchCount", Math.max(0, scrapeBestMatches));
        call.resolve(res);
    }

    private void failScrape(String code, String message) {
        PluginCall call = scrapeCall;
        scrapeCall = null;
        stopScrape();
        if (call != null) call.reject(message, code);
    }

    private void stopScrape() {
        main.removeCallbacks(scrapeTimeoutRunnable);
        main.removeCallbacks(scrapeTickRunnable);
        final WebView wv = scrapeView;
        scrapeView = null;
        if (wv == null) return;
        try {
            wv.setWebViewClient(new WebViewClient());
            wv.setWebChromeClient(new WebChromeClient());
            wv.stopLoading();
            wv.loadUrl("about:blank");
            ViewGroup parent = (ViewGroup) wv.getParent();
            if (parent != null) parent.removeView(wv);
            wv.destroy();
        } catch (Throwable t) {
            Log.w(TAG, "Error al destruir el WebView de listado", t);
        }
    }

    private boolean isScrapeSite(String host) {
        if (host == null || scrapeHost.isEmpty()) return false;
        String h = host.toLowerCase(Locale.ROOT);
        return h.equals(scrapeHost) || baseDomain(h).equals(baseDomain(scrapeHost));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createScrapeView() {
        WebView wv = new WebView(getActivity());
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(true);
        s.setBlockNetworkImage(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setUserAgentString(s.getUserAgentString().replace("; wv", ""));
        CookieManager.getInstance().setAcceptCookie(true);

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return isAdUrl(request.getUrl()) ? emptyResponse() : null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if (!scheme.equals("http") && !scheme.equals("https")) return true;
                if (isAdUrl(uri)) return true;
                // Las redirecciones del servidor a un dominio espejo se permiten; los saltos por JS a otro sitio no
                if (request.isForMainFrame() && android.os.Build.VERSION.SDK_INT >= 24 && request.isRedirect()) return false;
                return request.isForMainFrame() && !isScrapeSite(uri.getHost());
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                String h = url == null ? "" : hostOf(url);
                if (!h.isEmpty()) { scrapeHost = h; scrapeFinalUrl = url; }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                scrapeLoaded = true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame() && scrapeCall != null) {
                    final String msg = "No se pudo cargar la página (" + error.getDescription() + ")";
                    main.post(() -> failScrape("LOAD_ERROR", msg));
                }
            }
        });
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                return false;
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
        });

        wv.setFocusable(false);
        wv.setFocusableInTouchMode(false);
        wv.setClickable(false);
        wv.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        wv.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(VIEW_W, VIEW_H);
        lp.leftMargin = -(VIEW_W + 200);
        lp.topMargin = 0;
        ViewGroup content = getActivity().findViewById(android.R.id.content);
        content.addView(wv, lp);
        wv.onResume();
        return wv;
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        done = true;
        pendingCall = null;
        stopTimers();
        destroyWebView();
        scrapeCall = null;
        stopScrape();
    }
}
