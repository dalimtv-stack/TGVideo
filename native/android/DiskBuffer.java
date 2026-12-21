package com.tgvideo.app;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * Búfer en archivo temporal para wifi inestable (Ajustes de dispositivo → Búfer → «Archivo temporal»).
 *
 * Un hilo propio descarga el vídeo del túnel local (LocalStreamServer → Telegram) por delante de lo que
 * está leyendo ExoPlayer y lo guarda en la carpeta de caché de la app. ExoPlayer lee SOLO de ahí: si el
 * trozo que necesita aún no está, espera a que llegue.
 *
 * v0.9.82 — sin SimpleCache. Antes se usaba la caché de Media3 (SimpleCache + base de datos SQLite):
 * cada trozo guardado hacía DOS escrituras en SQLite (con su sincronización a disco) DENTRO del cerrojo
 * global de la caché. En teles con memoria interna lenta (MiTV) eso tarda a veces segundos, y mientras
 * tanto se quedaban esperando el lector de ExoPlayer y el hilo principal de la app (que consulta el
 * búfer cada 400 ms para la barra de tiempo): vídeo y mando bloqueados con cientos de MB ya en disco.
 * Ahora:
 *  - el vídeo se guarda en bloques de 1 MB, un archivo por bloque (se escribe en «.tmp» y se renombra
 *    al completarse: sin base de datos ni sincronizaciones forzadas);
 *  - qué bloques hay se sabe con una tabla en memoria: consultarla no toca el disco ni espera a nadie;
 *  - la lectura de ExoPlayer abre directamente el archivo del bloque.
 *
 * Igual que antes: los primeros minutos por delante se bajan a toda velocidad; a partir de ahí, a un ritmo
 * algo mayor que el del vídeo (más despacio en pausa), para no ocupar el procesador de la tele.
 * Los archivos se borran al cerrar el vídeo y al abrir otro (restos de una sesión anterior).
 */
final class DiskBuffer {
    private static final String TAG = "TGVideoDiskBuffer";
    private static final int BLOCK = 1024 * 1024;                       // 1 MB por bloque (y por archivo)
    private static final int FAST_RUN_BLOCKS = 4;                       // a toda velocidad: hasta 4 MB por petición
    private static final long KEEP_BEHIND_BYTES = 48L * 1024 * 1024;    // lo ya visto que se conserva (retrocesos cortos)
    // v0.9.86: antes solo se dejaban 300 MB libres: en una tele con poco almacenamiento el búfer se comía casi
    // todo el espacio y el sistema (que necesita sitio para su propia caché y para la web) se arrastraba.
    private static final long RESERVE_MIN_BYTES = 768L * 1024 * 1024;   // espacio que siempre se deja libre…
    private static final int RESERVE_TOTAL_DIVISOR = 10;                // …o el 10 % del almacenamiento, si es mayor
    private static final double MAX_FREE_SHARE = 0.5;                   // nunca más de la mitad del espacio libre
    private static final long SPACE_FLOOR_BYTES = 96L * 1024 * 1024;    // mínimo que se mantiene aunque falte espacio
    private static final int SPACE_CHECK_BLOCKS = 8;                    // cada cuántos bloques se vuelve a mirar el espacio libre
    static final long MIN_USEFUL_BYTES = 192L * 1024 * 1024;

    // Ritmo de descarga una vez hay colchón (para no ocupar el procesador de la tele sin necesidad)
    private static final int FAST_AHEAD_SEC = 180;                      // por debajo de 3 min por delante: a tope
    private static final long FAST_AHEAD_MIN_BYTES = 96L * 1024 * 1024;
    private static final long FAST_AHEAD_UNKNOWN_BYTES = 256L * 1024 * 1024; // duración aún desconocida
    private static final double PLAY_RATE_FACTOR = 1.25;                // reproduciendo: 1,25 × el del vídeo
    private static final long PLAY_MIN_BPS = 512L * 1024;
    private static final long PLAY_UNKNOWN_BPS = 1024L * 1024;
    private static final double PAUSE_RATE_FACTOR = 0.3;                // en pausa: 0,3 × el del vídeo…
    private static final long PAUSE_MIN_BPS = 256L * 1024;              // …entre 256 KB/s
    private static final long PAUSE_MAX_BPS = 768L * 1024;              // …y 768 KB/s
    private static final long READ_WAIT_MS = 120000;                    // espera máxima de un trozo antes de dar error
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 60000;

    private static final String DIR_NAME = "tgv-disk-buffer";
    private static boolean cleanedAtStart = false;

    /**
     * Bytes que se pueden usar: lo elegido en Ajustes, sin pasar de la mitad del espacio libre y dejando
     * siempre una reserva (768 MB o el 10 % del almacenamiento, lo que sea mayor).
     */
    static long usableBytes(Context ctx, long wantedBytes) {
        File cache = ctx.getCacheDir();
        long free = cache.getUsableSpace();
        long room = Math.min(free - reserveBytes(cache), (long) (free * MAX_FREE_SHARE));
        return Math.max(0, Math.min(wantedBytes, room));
    }

    private static long reserveBytes(File f) {
        return Math.max(RESERVE_MIN_BYTES, f.getTotalSpace() / RESERVE_TOTAL_DIVISOR);
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    private final Uri uri;
    private final String url;
    private final long totalSize;
    private final int blockCount;
    private final long wantedBytes;           // el límite con el que se creó (ya recortado al arrancar)
    private final File dir;
    private final File cacheRoot;             // para volver a mirar el espacio libre mientras se descarga
    private volatile long maxBytes;           // límite actual: baja si el equipo se queda sin espacio
    private volatile long aheadBytes;
    private volatile long keepBehind;

    /** Tabla en memoria: true = bloque completo en disco. Solo se toca con `lock` (nunca durante E/S). */
    private final boolean[] have;
    private final Object lock = new Object();
    private long bytesOnDisk = 0;            // suma de los bloques completos (con `lock`)

    private volatile boolean stopped = false;
    private volatile long readerPos = 0;       // posición del lector de ExoPlayer más reciente
    private volatile long demandPos = -1;      // posición que un lector espera y aún no está guardada
    private volatile HttpURLConnection currentConn;
    private volatile boolean abortRequested = false; // corte buscado (salto/cierre): no cuenta como error
    private volatile int runFirst = -1, runLast = -1; // bloques que se están bajando ahora
    private volatile double speedBps = 0;
    private volatile long lastBlockAt = 0;     // cuándo se completó el último bloque
    private volatile boolean downloading = false;
    private volatile long mediaBytesPerSec = 0; // ritmo del vídeo (tamaño / duración); 0 = aún no se sabe
    private volatile boolean paused = false;    // el usuario ha pausado (no cuenta la espera inicial)
    private volatile int fastAheadSec = FAST_AHEAD_SEC;
    private volatile long nextPacedAt = 0;      // turno del siguiente bloque a ritmo
    private int blocksSinceSpaceCheck = 0;  // solo el hilo de descarga
    private final byte[] ioBuf = new byte[64 * 1024]; // v0.9.94: uno para todo el vídeo (antes, uno nuevo por petición)
    private Thread thread;

    DiskBuffer(Context ctx, Uri uri, long totalSize, long maxBytes) {
        this.uri = uri;
        this.url = uri.toString();
        this.totalSize = totalSize;
        this.blockCount = (int) Math.max(1, (totalSize + BLOCK - 1) / BLOCK);
        this.have = new boolean[blockCount];
        this.wantedBytes = maxBytes;
        this.cacheRoot = ctx.getCacheDir();
        applyLimit(maxBytes);
        File root = new File(ctx.getCacheDir(), DIR_NAME);
        synchronized (DiskBuffer.class) {
            if (!cleanedAtStart) {
                // Restos de una sesión anterior (la app se cerró con un vídeo abierto, o la caché de Media3
                // de versiones anteriores): fuera
                deleteTree(root);
                cleanedAtStart = true;
            } else {
                // Solo queda el vídeo actual
                File[] old = root.listFiles();
                if (old != null) for (File f : old) deleteTree(f);
            }
        }
        this.dir = new File(root, "s" + System.currentTimeMillis());
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
    }

    void start() {
        thread = new Thread(this::loop, "tgv-disk-buffer");
        thread.setDaemon(true);
        thread.setPriority(Thread.NORM_PRIORITY - 1);
        thread.start();
    }

    void stop() {
        stopped = true;
        abortConnection();
        synchronized (lock) { lock.notifyAll(); }
        if (thread != null) thread.interrupt();
        final Thread t = thread;
        new Thread(() -> {
            try { if (t != null) t.join(5000); } catch (InterruptedException ignored) {}
            deleteTree(dir);
        }, "tgv-disk-buffer-clean").start();
    }

    /** Factoría de DataSource para ExoPlayer: lee solo del archivo temporal. */
    DataSource.Factory playerFactory() {
        return Reader::new;
    }

    // ---------------- Consultas (memoria, sin disco: se pueden llamar desde el hilo principal) ----------------

    private static int blockOf(long pos) { return (int) (pos / BLOCK); }
    private long blockStart(int b) { return (long) b * BLOCK; }
    private int blockLen(int b) { return (int) Math.min(BLOCK, totalSize - blockStart(b)); }

    private boolean isHave(int b) {
        synchronized (lock) { return b >= 0 && b < blockCount && have[b]; }
    }

    /** Bytes seguidos ya guardados a partir de pos (como mucho limit). */
    long cachedFrom(long pos, long limit) {
        if (pos < 0 || limit <= 0 || pos >= totalSize) return 0;
        long end = Math.min(totalSize, pos + limit);
        long n = 0;
        synchronized (lock) {
            int b = blockOf(pos);
            long p = pos;
            while (p < end && b < blockCount && have[b]) {
                long bEnd = Math.min(end, blockStart(b) + blockLen(b));
                n += bEnd - p;
                p = bEnd;
                b++;
            }
        }
        return n;
    }

    long readerPosition() { return readerPos; }
    long aheadOfReader() { return cachedFrom(readerPos, totalSize - readerPos); }
    long capacityAhead() { return aheadBytes; }
    long totalSize() { return totalSize; }

    /** Velocidad de descarga reciente; 0 si hay un bloque en curso y no termina desde hace más de 10 s. */
    double speedBytesPerSec() {
        if (downloading && lastBlockAt > 0 && System.currentTimeMillis() - lastBlockAt > 10000) return 0;
        return speedBps;
    }

    /** Milisegundos que lleva la descarga sin completar ningún bloque (0 si está al día o esperando a ExoPlayer). */
    long stalledMs() {
        if (!downloading || lastBlockAt == 0) return 0;
        return Math.max(0, System.currentTimeMillis() - lastBlockAt);
    }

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

    private long fastAheadBytes() {
        long rate = mediaBytesPerSec;
        long b = rate > 0 ? Math.max(FAST_AHEAD_MIN_BYTES, rate * fastAheadSec) : FAST_AHEAD_UNKNOWN_BYTES;
        return Math.min(b, aheadBytes);
    }

    private long pacedBytesPerSec() {
        long rate = mediaBytesPerSec;
        if (paused) {
            long t = rate > 0 ? (long) (rate * PAUSE_RATE_FACTOR) : PAUSE_MIN_BPS;
            return Math.max(PAUSE_MIN_BPS, Math.min(PAUSE_MAX_BPS, t));
        }
        return rate > 0 ? Math.max(PLAY_MIN_BPS, (long) (rate * PLAY_RATE_FACTOR)) : PLAY_UNKNOWN_BPS;
    }

    /** Fija el límite de bytes y recalcula la ventana por delante y lo que se conserva detrás. */
    private void applyLimit(long max) {
        long keep = Math.min(KEEP_BEHIND_BYTES, max / 4);
        aheadBytes = Math.max(max / 2, max - keep - (long) (FAST_RUN_BLOCKS + 2) * BLOCK);
        keepBehind = keep;
        maxBytes = max;
    }

    /**
     * Vuelve a mirar el espacio libre: otras apps o descargas pueden haberlo consumido desde que empezó el
     * vídeo (o el disco se ha llenado de golpe). El límite baja (nunca de SPACE_FLOOR_BYTES) y vuelve a
     * subir, sin pasar de lo elegido, si el espacio se libera. makeRoom() borra lo que sobre.
     */
    private void recheckSpace() {
        long free = cacheRoot.getUsableSpace();
        long used;
        synchronized (lock) { used = bytesOnDisk; }
        long room = Math.min(used + free - reserveBytes(cacheRoot), (long) ((used + free) * MAX_FREE_SHARE));
        long target = Math.max(SPACE_FLOOR_BYTES, Math.min(wantedBytes, room));
        long cur = maxBytes;
        if (Math.abs(target - cur) < 16L * BLOCK) return; // cambios pequeños: no se toca
        applyLimit(target);
        Log.w(TAG, "Límite del búfer en disco " + (cur >> 20) + " → " + (target >> 20) + " MB (libre: " + (free >> 20) + " MB)");
    }

    // ---------------- Hilo de descarga ----------------

    private void loop() {
        long errors = 0;
        long winStart = System.currentTimeMillis();
        long winBytes = 0;
        lastBlockAt = winStart;
        while (!stopped) {
            try {
                int first;
                int count;
                long pacedBps = 0;
                long demand = demandPos;
                if (demand >= 0 && demand < totalSize && !isHave(blockOf(demand))) {
                    // ExoPlayer espera este trozo (arranque, salto, índice al final del archivo): primero
                    first = blockOf(demand);
                    count = 1;
                } else {
                    long from = readerPos;
                    long ahead = cachedFrom(from, aheadBytes);
                    if (ahead >= aheadBytes || from + ahead >= totalSize) {
                        lastBlockAt = System.currentTimeMillis(); // al día: no cuenta como descarga parada
                        waitMs(250);
                        continue;
                    }
                    first = blockOf(from + ahead);
                    if (ahead >= fastAheadBytes()) {
                        long now = System.currentTimeMillis();
                        if (now < nextPacedAt) {
                            lastBlockAt = now; // espera buscada
                            waitMs(Math.min(250, nextPacedAt - now));
                            continue;
                        }
                        pacedBps = pacedBytesPerSec();
                        count = 1;
                    } else {
                        nextPacedAt = 0;
                        count = FAST_RUN_BLOCKS;
                    }
                }
                // Solo bloques que faltan y seguidos
                int last = first;
                while (last + 1 < blockCount && last + 1 < first + count && !isHave(last + 1)) last++;
                if (isHave(first)) { waitMs(50); continue; }
                if (!makeRoom(first, last - first + 1)) {
                    lastBlockAt = System.currentTimeMillis();
                    waitMs(500); // sin sitio (todo lo guardado aún hace falta): se espera a que ExoPlayer avance
                    continue;
                }
                long t0 = System.currentTimeMillis();
                int done = fetchRun(first, last);
                long now = System.currentTimeMillis();
                if (done > 0) errors = 0;
                long bytes = 0;
                for (int b = first; b < first + done; b++) bytes += blockLen(b);
                winBytes += bytes;
                nextPacedAt = pacedBps > 0 && bytes > 0 ? t0 + bytes * 1000L / pacedBps : 0;
                if (now - winStart >= 3000) {
                    speedBps = winBytes * 1000.0 / (now - winStart);
                    winStart = now;
                    winBytes = 0;
                }
                if (now - t0 > 15000) Log.w(TAG, "Bloques " + first + "-" + last + " tardaron " + (now - t0) + " ms");
            } catch (InterruptedIOException e) {
                if (stopped) break;
            } catch (Exception e) {
                if (stopped) break;
                if (abortRequested) { abortRequested = false; continue; } // salto: se atiende ya la nueva posición
                errors++;
                Log.w(TAG, "Error descargando al archivo temporal (" + errors + "): " + e.getMessage());
                // Un disco lleno también acaba aquí (ENOSPC): se vuelve a medir el espacio y se baja el límite
                try { recheckSpace(); } catch (Exception ignored) {}
                waitMs(Math.min(3000, 300L * errors)); // wifi caído: se reintenta sin rendirse
            } finally {
                downloading = false;
                runFirst = -1;
                runLast = -1;
                currentConn = null;
            }
        }
    }

    /**
     * Baja los bloques first..last con una sola petición al túnel local y los va guardando uno a uno
     * (cada bloque se puede leer en cuanto se completa). Devuelve cuántos bloques completó.
     */
    private int fetchRun(int first, int last) throws IOException {
        long start = blockStart(first);
        long end = blockStart(last) + blockLen(last) - 1;
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(CONNECT_TIMEOUT_MS);
        c.setReadTimeout(READ_TIMEOUT_MS);
        c.setUseCaches(false);
        c.setRequestProperty("Range", "bytes=" + start + "-" + end);
        c.setRequestProperty("Accept-Encoding", "identity");
        abortRequested = false;
        currentConn = c;
        runFirst = first;
        runLast = last;
        downloading = true;
        int done = 0;
        byte[] buf = ioBuf;
        try {
            int code = c.getResponseCode();
            if (code != 206 && code != 200) throw new IOException("HTTP " + code);
            if (code == 200 && start > 0) throw new IOException("El túnel no admite rangos");
            InputStream in = c.getInputStream();
            for (int b = first; b <= last && !stopped; b++) {
                int len = blockLen(b);
                File tmp = new File(dir, "b" + b + ".tmp");
                int got = 0;
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    while (got < len) {
                        if (stopped) throw new InterruptedIOException();
                        int r = in.read(buf, 0, Math.min(buf.length, len - got));
                        if (r < 0) break;
                        out.write(buf, 0, r);
                        got += r;
                    }
                } catch (IOException | RuntimeException e) {
                    // Corte a medias (salto, cierre, wifi caído, disco lleno): el trozo parcial no se queda en
                    // disco (no cuenta en bytesOnDisk y antes se acumulaban hasta cerrar el vídeo)
                    //noinspection ResultOfMethodCallIgnored
                    tmp.delete();
                    throw e;
                }
                if (got < len) {
                    //noinspection ResultOfMethodCallIgnored
                    tmp.delete();
                    if (done == 0) throw new IOException("Bloque incompleto (" + got + " de " + len + " bytes)");
                    break;
                }
                File fin = new File(dir, "b" + b);
                if (!tmp.renameTo(fin)) {
                    //noinspection ResultOfMethodCallIgnored
                    tmp.delete();
                    throw new IOException("No se pudo guardar el bloque " + b);
                }
                synchronized (lock) {
                    if (!have[b]) { have[b] = true; bytesOnDisk += len; }
                    lock.notifyAll();
                }
                lastBlockAt = System.currentTimeMillis();
                done++;
                if (++blocksSinceSpaceCheck >= SPACE_CHECK_BLOCKS) {
                    blocksSinceSpaceCheck = 0;
                    recheckSpace();
                }
            }
        } finally {
            try { c.disconnect(); } catch (Exception ignored) {}
        }
        return done;
    }

    private void abortConnection() {
        HttpURLConnection c = currentConn;
        if (c != null) {
            abortRequested = true;
            // disconnect() desde otro hilo corta la lectura en curso (salto o cierre)
            new Thread(() -> { try { c.disconnect(); } catch (Exception ignored) {} }, "tgv-disk-abort").start();
        }
    }

    /**
     * Deja sitio para `count` bloques nuevos sin pasar del tamaño elegido: borra lo ya visto y, si hace
     * falta, lo más lejano por delante (restos de antes de un salto). false si no hay nada que borrar.
     */
    private boolean makeRoom(int firstNew, int count) {
        long need = (long) count * BLOCK;
        int readerBlock = blockOf(readerPos);
        int keepFrom = blockOf(Math.max(0, readerPos - keepBehind));
        int keepTo = blockOf(Math.min(totalSize - 1, readerPos + aheadBytes)) + FAST_RUN_BLOCKS;
        java.util.ArrayList<Integer> victims = new java.util.ArrayList<>();
        synchronized (lock) {
            long used = bytesOnDisk;
            if (used + need <= maxBytes) return true;
            // 1. Lo que ya quedó atrás (lo más antiguo primero)
            for (int b = 0; b < keepFrom && used + need > maxBytes; b++) {
                if (have[b]) { have[b] = false; used -= blockLen(b); victims.add(b); }
            }
            // 2. Lo que está más allá de la ventana, empezando por lo más lejano
            for (int b = blockCount - 1; b > Math.max(keepTo, firstNew + count) && used + need > maxBytes; b--) {
                if (b <= readerBlock) break;
                if (have[b]) { have[b] = false; used -= blockLen(b); victims.add(b); }
            }
            // 3. ExoPlayer espera este trozo (salto) y aún no hay sitio: se borra lo más alejado de donde lee
            if (used + need > maxBytes && demandPos >= 0 && blockOf(demandPos) == firstNew) {
                int guardLo = readerBlock - 2, guardHi = readerBlock + FAST_RUN_BLOCKS + 4;
                int lo = 0, hi = blockCount - 1;
                while (used + need > maxBytes && lo <= hi) {
                    int b = (readerBlock - lo) >= (hi - readerBlock) ? lo++ : hi--;
                    if (b >= guardLo && b <= guardHi) continue;
                    if (have[b]) { have[b] = false; used -= blockLen(b); victims.add(b); }
                }
            }
            bytesOnDisk = used;
        }
        // Borrado de archivos fuera del cerrojo
        for (int b : victims) {
            //noinspection ResultOfMethodCallIgnored
            new File(dir, "b" + b).delete();
        }
        // Si aún faltara un poco de sitio, se permite pasarse por unos pocos MB (no se para la descarga)
        return !victims.isEmpty();
    }

    /** Un bloque que se creía guardado no se puede leer: se marca como que falta (se volverá a bajar). */
    private void forget(int b) {
        synchronized (lock) {
            if (b >= 0 && b < blockCount && have[b]) { have[b] = false; bytesOnDisk -= blockLen(b); }
        }
    }

    private void waitMs(long ms) {
        synchronized (lock) {
            try { lock.wait(Math.max(1, ms)); } catch (InterruptedException ignored) {}
        }
    }

    // ---------------- Lector para ExoPlayer ----------------

    /** DataSource que sirve el vídeo desde los bloques guardados, esperando a que el hilo de descarga los traiga. */
    /**
     * v0.9.94 — Lectura con búfer propio. ExoPlayer pide muchas lecturas pequeñas (cabeceras de cada
     * fotograma en MKV/MP4) y antes cada una era un seek + read al archivo: miles de llamadas al sistema por
     * segundo. Con un vídeo de ~15 Mbps en la MiTV (21/12) ExoPlayer no conseguía llenar su memoria por
     * delante (2-7 s de 20 posibles) aunque había 200 MB ya en disco, y en cuanto la tele iba justa de memoria
     * o de procesador se quedaba sin datos: cortes de 1,4-2 s y audio sin alimentar. Ahora se lee del archivo
     * en tramos de 256 KB a un array que se reutiliza, y solo se hace seek cuando la posición salta.
     */
    private static final int READ_BUF_BYTES = 256 * 1024;

    private final class Reader implements DataSource {
        private long pos;
        private long remaining;
        private boolean opened;
        private int fileBlock = -1;
        private long filePos = -1;              // posición dentro del archivo del bloque (-1 = desconocida)
        @Nullable private RandomAccessFile file;
        @Nullable private byte[] rbuf;          // se crea en la primera lectura y se reutiliza
        private int rbufBlock = -1;
        private long rbufFrom;                  // posición (dentro del bloque) del primer byte del búfer
        private int rbufLen;

        @Override public void addTransferListener(TransferListener transferListener) { /* sin medidor de ancho de banda */ }

        @Override
        public long open(DataSpec dataSpec) throws IOException {
            if (stopped) throw new IOException("Búfer en archivo temporal cerrado");
            pos = dataSpec.position;
            if (pos > totalSize) throw new IOException("Posición fuera del archivo");
            remaining = dataSpec.length != C.LENGTH_UNSET ? Math.min(dataSpec.length, totalSize - pos) : totalSize - pos;
            readerPos = pos;
            rbufBlock = -1;
            if (pos < totalSize && !isHave(blockOf(pos))) {
                demandPos = pos;
                // Salto: lo que se estaba bajando ya no hace falta ahora; se corta para atender esto
                int b = blockOf(pos);
                if (downloading && (b < runFirst || b > runLast)) abortConnection();
                synchronized (lock) { lock.notifyAll(); }
            }
            opened = true;
            return remaining;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (remaining <= 0) return C.RESULT_END_OF_INPUT;
            while (true) {
                int b = blockOf(pos);
                long inBlock = pos - blockStart(b);
                int want = (int) Math.min(Math.min(length, remaining), blockLen(b) - inBlock);
                // 1. Lo pedido ya está en el búfer propio: sin tocar el archivo
                if (rbufBlock == b && inBlock >= rbufFrom && inBlock < rbufFrom + rbufLen) {
                    int n = (int) Math.min(want, rbufFrom + rbufLen - inBlock);
                    System.arraycopy(rbuf, (int) (inBlock - rbufFrom), buffer, offset, n);
                    pos += n;
                    remaining -= n;
                    readerPos = pos;
                    return n;
                }
                if (fileBlock != b || file == null) openBlock(b);
                boolean direct = want >= READ_BUF_BYTES; // lecturas grandes: directas al array de ExoPlayer
                if (!direct && rbuf == null) rbuf = new byte[READ_BUF_BYTES];
                int toRead = direct ? want : (int) Math.min(READ_BUF_BYTES, blockLen(b) - inBlock);
                int n;
                try {
                    if (filePos != inBlock) file.seek(inBlock);
                    n = file.read(direct ? buffer : rbuf, direct ? offset : 0, toRead);
                } catch (IOException e) {
                    closeFile();
                    throw e;
                }
                filePos = n > 0 ? inBlock + n : -1;
                if (n > 0 && !direct) {
                    rbufBlock = b;
                    rbufFrom = inBlock;
                    rbufLen = n;
                    continue; // se sirve desde el búfer en la siguiente vuelta
                }
                if (n <= 0) {
                    // El archivo del bloque se borró o quedó corto (no debería pasar): se vuelve a pedir
                    closeFile();
                    forget(b);
                    continue;
                }
                pos += n;
                remaining -= n;
                readerPos = pos;
                return n;
            }
        }

        /** Espera a que el bloque b esté guardado y lo abre. */
        private void openBlock(int b) throws IOException {
            closeFile();
            long waitedFrom = System.currentTimeMillis();
            while (true) {
                if (stopped) throw new IOException("Búfer en archivo temporal cerrado");
                if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                if (isHave(b)) {
                    try {
                        file = new RandomAccessFile(new File(dir, "b" + b), "r");
                        fileBlock = b;
                        filePos = 0;
                        if (demandPos >= 0 && blockOf(demandPos) == b) demandPos = -1;
                        return;
                    } catch (IOException e) {
                        // Borrado justo ahora: se marca como que falta y se espera de nuevo
                        forget(b);
                    }
                }
                if (System.currentTimeMillis() - waitedFrom > READ_WAIT_MS) {
                    throw new IOException("Sin datos del vídeo tras " + (READ_WAIT_MS / 1000) + " s");
                }
                demandPos = pos;
                synchronized (lock) {
                    lock.notifyAll();
                    try { lock.wait(100); } catch (InterruptedException e) { throw new InterruptedIOException(); }
                }
            }
        }

        private void closeFile() {
            RandomAccessFile f = file;
            file = null;
            fileBlock = -1;
            filePos = -1;
            rbufBlock = -1;
            if (f != null) { try { f.close(); } catch (IOException ignored) {} }
        }

        @Nullable @Override public Uri getUri() { return opened ? uri : null; }

        @Override public Map<String, List<String>> getResponseHeaders() { return Collections.emptyMap(); }

        @Override
        public void close() {
            opened = false;
            closeFile();
        }
    }
}