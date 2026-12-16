package com.tgvideo.app;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.PlaceholderDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.CacheSpan;
import androidx.media3.datasource.cache.CacheWriter;
import androidx.media3.datasource.cache.NoOpCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;

import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.NavigableSet;

/**
 * Búfer en archivo temporal para wifi inestable (Ajustes de dispositivo → Búfer → «Archivo temporal»).
 *
 * Un hilo propio descarga el vídeo del túnel local (LocalStreamServer → Telegram) por delante de lo que
 * está leyendo ExoPlayer y lo guarda en la carpeta de caché de la app (no en memoria). ExoPlayer lee SOLO
 * de ese archivo: si el trozo que necesita aún no está, espera a que llegue. Así:
 *  - se puede guardar mucho más que en memoria (cientos de MB o varios GB por delante);
 *  - los primeros minutos por delante se bajan a toda velocidad; a partir de ahí, a un ritmo algo mayor
 *    que el del vídeo (y más despacio en pausa). Descargar y descifrar Telegram ocupa el procesador:
 *    en teles de gama baja, bajarlo todo de golpe atascaba el mando y hacía saltar fotogramas;
 *  - un corte de wifi de un minuto no para el vídeo si hay colchón suficiente.
 *
 * El archivo se borra al cerrar el vídeo y al abrir la app (restos de una sesión anterior).
 */
final class DiskBuffer {
    private static final String TAG = "TGVideoDiskBuffer";
    private static final long BLOCK_BYTES = 4L * 1024 * 1024;         // descarga en bloques de 4 MB
    private static final long DEMAND_BLOCK_BYTES = 1024L * 1024;      // trozo pedido por ExoPlayer que falta
    private static final long KEEP_BEHIND_BYTES = 48L * 1024 * 1024;  // lo ya visto que se conserva (retrocesos cortos)
    private static final long FREE_SPACE_MARGIN = 300L * 1024 * 1024; // nunca llenar del todo el almacenamiento
    static final long MIN_USEFUL_BYTES = 192L * 1024 * 1024;

    // Ritmo de descarga una vez hay colchón (para no ocupar el procesador de la tele sin necesidad)
    private static final int FAST_AHEAD_SEC = 180;                     // por debajo de 3 min por delante: a tope
    private static final long FAST_AHEAD_MIN_BYTES = 96L * 1024 * 1024;
    private static final long FAST_AHEAD_UNKNOWN_BYTES = 256L * 1024 * 1024; // duración aún desconocida
    private static final long PACED_BLOCK_BYTES = 1024L * 1024;        // bloques pequeños: ráfagas cortas
    private static final double PLAY_RATE_FACTOR = 1.25;               // reproduciendo: 1,25 × el del vídeo
    private static final long PLAY_MIN_BPS = 512L * 1024;
    private static final long PLAY_UNKNOWN_BPS = 1024L * 1024;
    private static final double PAUSE_RATE_FACTOR = 0.3;               // en pausa: 0,3 × el del vídeo…
    private static final long PAUSE_MIN_BPS = 256L * 1024;             // …entre 256 KB/s
    private static final long PAUSE_MAX_BPS = 768L * 1024;             // …y 768 KB/s
    private static final long READ_WAIT_MS = 120000;                 // espera máxima de un trozo antes de dar error

    private static SimpleCache cache;
    private static StandaloneDatabaseProvider db;

    /** Caché única del proceso (SimpleCache no admite dos instancias sobre la misma carpeta). */
    static synchronized SimpleCache cache(Context ctx) {
        if (cache == null) {
            File dir = new File(ctx.getCacheDir(), "tgv-disk-buffer");
            db = new StandaloneDatabaseProvider(ctx.getApplicationContext());
            cache = new SimpleCache(dir, new NoOpCacheEvictor(), db);
            // Restos de una sesión anterior (la app se cerró con un vídeo abierto)
            for (String key : new ArrayList<>(cache.getKeys())) {
                try { cache.removeResource(key); } catch (Exception ignored) {}
            }
        }
        return cache;
    }

    /** Bytes que se pueden usar: lo elegido en Ajustes, sin bajar de 300 MB libres en el equipo. */
    static long usableBytes(Context ctx, long wantedBytes) {
        long free = new File(ctx.getCacheDir().getAbsolutePath()).getUsableSpace();
        return Math.max(0, Math.min(wantedBytes, free - FREE_SPACE_MARGIN));
    }

    private final SimpleCache simpleCache;
    private final Uri uri;
    private final String key;
    private final long totalSize;
    private final long maxBytes;
    private final long aheadBytes;
    private final CacheDataSource.Factory writeFactory;
    private final CacheDataSource.Factory readFactory;
    private final Object lock = new Object();

    private volatile boolean stopped = false;
    private volatile long readerPos = 0;      // posición del lector de ExoPlayer más reciente
    private volatile long demandPos = -1;     // posición que un lector espera y aún no está guardada
    private volatile CacheWriter currentWriter;
    private volatile long writerStart = -1, writerEnd = -1;
    private volatile long downloadedBytes = 0;
    private volatile double speedBps = 0;
    private volatile long lastBlockAt = 0;    // cuándo terminó el último bloque descargado
    private volatile long mediaBytesPerSec = 0; // ritmo del vídeo (tamaño / duración); 0 = aún no se sabe
    private volatile boolean paused = false;    // el usuario ha pausado (no cuenta la espera inicial)
    private volatile int fastAheadSec = FAST_AHEAD_SEC;
    private volatile long nextPacedAt = 0;      // turno del siguiente bloque a ritmo
    private Thread thread;

    DiskBuffer(Context ctx, Uri uri, long totalSize, long maxBytes) {
        this.simpleCache = cache(ctx);
        this.uri = uri;
        this.key = "tgv:" + uri.toString();
        this.totalSize = totalSize;
        this.maxBytes = maxBytes;
        this.aheadBytes = Math.max(64L * 1024 * 1024, maxBytes - KEEP_BEHIND_BYTES - BLOCK_BYTES);
        // Solo queda el vídeo actual
        for (String k : new ArrayList<>(simpleCache.getKeys())) {
            if (!k.equals(key)) { try { simpleCache.removeResource(k); } catch (Exception ignored) {} }
        }
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setConnectTimeoutMs(10000)
                .setReadTimeoutMs(60000);
        writeFactory = new CacheDataSource.Factory()
                .setCache(simpleCache)
                .setUpstreamDataSourceFactory(http)
                .setCacheKeyFactory(spec -> key);
        // Lectura de lo ya guardado: nunca va a la red (se abre siempre con la longitud que hay en disco)
        readFactory = new CacheDataSource.Factory()
                .setCache(simpleCache)
                .setUpstreamDataSourceFactory(PlaceholderDataSource.FACTORY)
                .setCacheWriteDataSinkFactory(null)
                .setCacheKeyFactory(spec -> key);
    }

    void start() {
        thread = new Thread(this::loop, "tgv-disk-buffer");
        thread.setDaemon(true);
        thread.setPriority(Thread.NORM_PRIORITY - 1);
        thread.start();
    }

    void stop() {
        stopped = true;
        CacheWriter w = currentWriter;
        if (w != null) w.cancel();
        synchronized (lock) { lock.notifyAll(); }
        if (thread != null) thread.interrupt();
        new Thread(() -> {
            try { if (thread != null) thread.join(5000); } catch (InterruptedException ignored) {}
            try { simpleCache.removeResource(key); } catch (Exception ignored) {}
        }, "tgv-disk-buffer-clean").start();
    }

    /** Factoría de DataSource para ExoPlayer: lee solo del archivo temporal. */
    DataSource.Factory playerFactory() {
        return Reader::new;
    }

    /** Bytes seguidos ya guardados a partir de pos (como mucho limit). */
    long cachedFrom(long pos, long limit) {
        if (pos < 0 || limit <= 0) return 0;
        long n = simpleCache.getCachedLength(key, pos, limit);
        return n > 0 ? n : 0;
    }

    long readerPosition() { return readerPos; }
    long aheadOfReader() { return cachedFrom(readerPos, totalSize - readerPos); }
    long capacityAhead() { return aheadBytes; }
    /** Velocidad de descarga reciente; 0 si hay un bloque en curso y no termina desde hace más de 10 s. */
    double speedBytesPerSec() {
        if (currentWriter != null && lastBlockAt > 0 && System.currentTimeMillis() - lastBlockAt > 10000) return 0;
        return speedBps;
    }
    /** Milisegundos que lleva la descarga sin completar ningún bloque (0 si está al día o esperando a ExoPlayer). */
    long stalledMs() {
        if (currentWriter == null || lastBlockAt == 0) return 0;
        return Math.max(0, System.currentTimeMillis() - lastBlockAt);
    }
    long totalSize() { return totalSize; }

    /**
     * Estado de la reproducción, que el plugin pasa cada 400 ms: duración (para el ritmo del vídeo),
     * si está en pausa y los segundos de espera inicial elegidos (esos se bajan siempre a toda velocidad).
     */
    void setPlayback(long durationMs, boolean isPaused, int startBufferSec) {
        if (durationMs > 0 && totalSize > 0) mediaBytesPerSec = Math.max(1, totalSize * 1000L / durationMs);
        fastAheadSec = Math.max(FAST_AHEAD_SEC, startBufferSec + 30);
        if (paused != isPaused) {
            paused = isPaused;
            if (!isPaused) nextPacedAt = 0;
            synchronized (lock) { lock.notifyAll(); } // al reanudar no se espera al turno lento
        }
    }

    /** Bytes por delante que se bajan sin límite de ritmo. */
    private long fastAheadBytes() {
        long rate = mediaBytesPerSec;
        long b = rate > 0 ? Math.max(FAST_AHEAD_MIN_BYTES, rate * fastAheadSec) : FAST_AHEAD_UNKNOWN_BYTES;
        return Math.min(b, aheadBytes);
    }

    /** Ritmo de descarga una vez superado fastAheadBytes(). */
    private long pacedBytesPerSec() {
        long rate = mediaBytesPerSec;
        if (paused) {
            long t = rate > 0 ? (long) (rate * PAUSE_RATE_FACTOR) : PAUSE_MIN_BPS;
            return Math.max(PAUSE_MIN_BPS, Math.min(PAUSE_MAX_BPS, t));
        }
        return rate > 0 ? Math.max(PLAY_MIN_BPS, (long) (rate * PLAY_RATE_FACTOR)) : PLAY_UNKNOWN_BPS;
    }

    // ---------------- Hilo de descarga ----------------

    private void loop() {
        long errors = 0;
        long winStart = System.currentTimeMillis();
        long winBytes = 0;
        lastBlockAt = winStart;
        while (!stopped) {
            try {
                long demand = demandPos;
                long start;
                long length;
                long pacedBps = 0; // > 0: bloque con ritmo limitado
                if (demand >= 0 && demand < totalSize && cachedFrom(demand, 1) == 0) {
                    // ExoPlayer espera este trozo (arranque, salto, índice al final del MKV): primero
                    start = demand;
                    length = Math.min(DEMAND_BLOCK_BYTES, holeLength(demand));
                } else {
                    long from = readerPos;
                    long have = cachedFrom(from, aheadBytes);
                    if (have >= aheadBytes || from + have >= totalSize) {
                        lastBlockAt = System.currentTimeMillis(); // al día: no cuenta como descarga parada
                        waitMs(250); // colchón completo: se espera a que ExoPlayer avance
                        continue;
                    }
                    start = from + have;
                    if (have >= fastAheadBytes()) {
                        // Ya hay colchón: se baja a ritmo, en bloques pequeños, dejando libre el procesador
                        long now = System.currentTimeMillis();
                        if (now < nextPacedAt) {
                            lastBlockAt = now; // espera buscada: no cuenta como descarga parada
                            waitMs(Math.min(250, nextPacedAt - now));
                            continue;
                        }
                        pacedBps = pacedBytesPerSec();
                        length = Math.min(PACED_BLOCK_BYTES, holeLength(start));
                    } else {
                        nextPacedAt = 0;
                        length = Math.min(BLOCK_BYTES, holeLength(start));
                    }
                }
                if (length <= 0) { waitMs(100); continue; }
                evict(start);
                DataSpec spec = new DataSpec.Builder().setUri(uri).setPosition(start).setLength(length).setKey(key).build();
                CacheWriter w = new CacheWriter(writeFactory.createDataSourceForDownloading(), spec, null, null);
                writerStart = start;
                writerEnd = start + length;
                currentWriter = w;
                long t0 = System.currentTimeMillis();
                w.cache();
                currentWriter = null;
                errors = 0;
                downloadedBytes += length;
                winBytes += length;
                long now = System.currentTimeMillis();
                lastBlockAt = now;
                // Turno del siguiente bloque a ritmo: lo que este bloque «debía» tardar a esa velocidad
                nextPacedAt = pacedBps > 0 ? t0 + length * 1000L / pacedBps : 0;
                if (now - winStart >= 3000) {
                    speedBps = winBytes * 1000.0 / (now - winStart);
                    winStart = now;
                    winBytes = 0;
                }
                if (now - t0 > 15000) Log.w(TAG, "Bloque de " + (length >> 10) + " KB tardó " + (now - t0) + " ms");
                synchronized (lock) { lock.notifyAll(); }
            } catch (InterruptedIOException e) {
                currentWriter = null;
                if (stopped) break;
            } catch (Exception e) {
                currentWriter = null;
                if (stopped) break;
                errors++;
                Log.w(TAG, "Error descargando al archivo temporal (" + errors + "): " + e.getMessage());
                waitMs(Math.min(3000, 300L * errors)); // wifi caído: se reintenta sin rendirse
            }
        }
    }

    /** Longitud del hueco (sin guardar) que empieza en pos, hasta el siguiente trozo guardado o el final. */
    private long holeLength(long pos) {
        long rest = totalSize - pos;
        if (rest <= 0) return 0;
        long n = simpleCache.getCachedLength(key, pos, rest);
        return n < 0 ? -n : 0;
    }

    /** Mantiene el archivo por debajo del tamaño elegido: borra lo visto y, si hace falta, lo más lejano. */
    private void evict(long nextWrite) {
        if (simpleCache.getCacheSpace() + BLOCK_BYTES <= maxBytes) return;
        NavigableSet<CacheSpan> set = simpleCache.getCachedSpans(key);
        List<CacheSpan> spans = new ArrayList<>(set);
        long keepFrom = Math.max(0, readerPos - KEEP_BEHIND_BYTES);
        // 1. Lo que ya quedó atrás
        for (CacheSpan s : spans) {
            if (simpleCache.getCacheSpace() + BLOCK_BYTES <= maxBytes) return;
            if (s.position + s.length <= keepFrom) safeRemove(s);
        }
        // 2. Lo que está más allá de la ventana (restos de antes de un salto), empezando por lo más lejano
        Collections.reverse(spans);
        long keepTo = readerPos + aheadBytes + BLOCK_BYTES;
        for (CacheSpan s : spans) {
            if (simpleCache.getCacheSpace() + BLOCK_BYTES <= maxBytes) return;
            if (s.position >= keepTo || (s.position > nextWrite + BLOCK_BYTES && s.position > readerPos)) safeRemove(s);
        }
    }

    private void safeRemove(CacheSpan s) {
        try { simpleCache.removeSpan(s); } catch (Exception ignored) {}
    }

    private void waitMs(long ms) {
        synchronized (lock) {
            try { lock.wait(ms); } catch (InterruptedException ignored) {}
        }
    }

    // ---------------- Lector para ExoPlayer ----------------

    /** DataSource que sirve el vídeo desde el archivo temporal, esperando a que el hilo de descarga lo traiga. */
    private final class Reader implements DataSource {
        private long pos;
        private long remaining;
        private boolean opened;
        @Nullable private DataSource inner;

        @Override public void addTransferListener(TransferListener transferListener) { /* sin medidor de ancho de banda */ }

        @Override
        public long open(DataSpec dataSpec) throws IOException {
            if (stopped) throw new IOException("Búfer en archivo temporal cerrado");
            pos = dataSpec.position;
            if (pos > totalSize) throw new IOException("Posición fuera del archivo");
            remaining = dataSpec.length != C.LENGTH_UNSET ? Math.min(dataSpec.length, totalSize - pos) : totalSize - pos;
            readerPos = pos;
            if (cachedFrom(pos, 1) == 0) {
                demandPos = pos;
                // Salto: el bloque que se estaba bajando ya no hace falta ahora; se corta para atender este
                CacheWriter w = currentWriter;
                if (w != null && (pos < writerStart || pos >= writerEnd)) w.cancel();
                synchronized (lock) { lock.notifyAll(); }
            }
            opened = true;
            return remaining;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (remaining == 0) return C.RESULT_END_OF_INPUT;
            while (true) {
                if (inner == null) openInner();
                int n = inner.read(buffer, offset, (int) Math.min(length, remaining));
                if (n == C.RESULT_END_OF_INPUT) {
                    closeInner();
                    if (remaining == 0) return C.RESULT_END_OF_INPUT;
                    continue;
                }
                pos += n;
                remaining -= n;
                readerPos = pos;
                return n;
            }
        }

        /** Espera a que haya datos guardados en pos y abre la lectura del disco solo sobre lo que ya hay. */
        private void openInner() throws IOException {
            long waitedFrom = System.currentTimeMillis();
            long avail;
            while ((avail = cachedFrom(pos, remaining)) == 0) {
                if (stopped) throw new IOException("Búfer en archivo temporal cerrado");
                if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                if (System.currentTimeMillis() - waitedFrom > READ_WAIT_MS) {
                    throw new IOException("Sin datos del vídeo tras " + (READ_WAIT_MS / 1000) + " s");
                }
                demandPos = pos;
                synchronized (lock) {
                    lock.notifyAll();
                    try { lock.wait(100); } catch (InterruptedException e) { throw new InterruptedIOException(); }
                }
            }
            if (demandPos == pos) demandPos = -1;
            DataSource ds = readFactory.createDataSource();
            ds.open(new DataSpec.Builder().setUri(uri).setPosition(pos).setLength(avail).setKey(key).build());
            inner = ds;
        }

        private void closeInner() throws IOException {
            DataSource ds = inner;
            inner = null;
            if (ds != null) ds.close();
        }

        @Nullable @Override public Uri getUri() { return opened ? uri : null; }

        @Override public Map<String, List<String>> getResponseHeaders() { return Collections.emptyMap(); }

        @Override
        public void close() throws IOException {
            opened = false;
            closeInner();
        }
    }
}
