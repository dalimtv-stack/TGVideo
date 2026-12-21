package com.tgvideo.app;

import android.util.Base64;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Servidor HTTP local de alto rendimiento para ExoPlayer.
 * Atiende peticiones HTTP Range con respuestas 206 Partial Content
 * y hace puente con el cliente de Telegram en la capa Web/Capacitor.
 */
public class LocalStreamServer {
    private static final String TAG = "TGVideoStreamServer";

    public interface RangeListener {
        void onNeedRange(String streamId, long start, long end, String requestId);
    }

    public static class StreamMeta {
        public final String id;
        public final long size;
        public final String mime;
        public final String name;

        public StreamMeta(String id, long size, String mime, String name) {
            this.id = id;
            this.size = size;
            this.mime = mime != null && !mime.isEmpty() ? mime : "video/mp4";
            this.name = name != null && !name.isEmpty() ? name : "video.mp4";
        }
    }

    private ServerSocket serverSocket;
    private Thread serverThread;
    private volatile boolean running = false;
    private int port = 0;
    private final RangeListener listener;
    private final Map<String, StreamMeta> streams = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<Chunk>> pendingChunks = new ConcurrentHashMap<>();

    /**
     * v0.9.94 — Trozo recibido de la capa web: los datos y cuántos bytes valen (el array puede ser mayor).
     *
     * Medido el 21/12 en la MiTV con un vídeo de ~15 Mbps: a 2 MB/s de descarga el recolector de basura de
     * Java saltaba 4-6 veces cada 15 s (0,7-1,4 s en total), frente a 1-2 veces con un vídeo de 0,6 MB/s.
     * Cada trozo de 512 KB era un array nuevo (más una copia si llegaba fragmentado): unos 2 MB de basura por
     * segundo. Ahora los arrays de 512 KB se reutilizan (ver takeBuffer/release).
     */
    static final class Chunk {
        final byte[] data;
        final int len;
        final boolean pooled;
        Chunk(byte[] data, int len, boolean pooled) { this.data = data; this.len = len; this.pooled = pooled; }
    }
    private static final Chunk EMPTY = new Chunk(new byte[0], 0, false);

    // Arrays de 512 KB reutilizables (como mucho POOL_MAX guardados: 4 MB)
    private static final int POOL_BUF_BYTES = 512 * 1024;
    private static final int POOL_MAX = 8;
    private final java.util.ArrayDeque<byte[]> bufPool = new java.util.ArrayDeque<>();

    /** Array para un trozo de n bytes: del almacén si cabe en 512 KB, si no uno nuevo del tamaño justo. */
    private byte[] takeBuffer(int n) {
        if (n > POOL_BUF_BYTES) return new byte[n];
        synchronized (bufPool) {
            byte[] b = bufPool.pollFirst();
            if (b != null) return b;
        }
        return new byte[POOL_BUF_BYTES];
    }

    /** Devuelve el array de un trozo ya entregado a ExoPlayer para reutilizarlo. */
    private void release(Chunk c) {
        if (c == null || !c.pooled || c.data.length != POOL_BUF_BYTES) return;
        synchronized (bufPool) {
            if (bufPool.size() < POOL_MAX) bufPool.addFirst(c.data);
        }
    }
    /*
     * Hilos SIN límite fijo (se reciclan y mueren a los 60 s sin uso). Antes había 12 fijos y los
     * compartían las conexiones de ExoPlayer y los POST /chunk que les entregan los datos: cuando
     * ExoPlayer reconectaba varias veces (tiempo de espera agotado), las conexiones viejas se quedaban
     * esperando su bloque hasta 2 minutos ocupando hilos, los POST /chunk se quedaban en cola sin hilo
     * libre y la descarga se atascaba entera: tirones de minutos y, a veces, el vídeo no llegaba a cargar.
     */
    private ExecutorService workerPool = newWorkerPool();

    private static ExecutorService newWorkerPool() {
        final AtomicInteger n = new AtomicInteger();
        ThreadFactory tf = r -> {
            Thread t = new Thread(r, "TGVideo-Stream-" + n.incrementAndGet());
            t.setDaemon(true);
            // v0.9.83: por debajo del hilo que reproduce (como el del archivo temporal): pasar bloques
            // al reproductor puede esperar unos milisegundos; el sonido y la imagen no
            t.setPriority(Thread.NORM_PRIORITY - 1);
            return t;
        };
        return Executors.newCachedThreadPool(tf);
    }

    /** Cada cuánto se comprueba, mientras se espera un bloque, si ExoPlayer sigue conectado. */
    private static final long POLL_MS = 400;
    /** Espera máxima por intento de bloque (la capa JS ya reintenta cada trozo por su cuenta). */
    private static final long BLOCK_WAIT_MS = 45000;
    /** Intentos por bloque mientras ExoPlayer siga conectado, antes de cortar la conexión. */
    private static final int BLOCK_ATTEMPTS = 3;

    // Bloques por petición a la capa de Telegram y cuántos se piden por adelantado
    private static final long BIG_FILE_BYTES = 4L * 1024L * 1024L * 1024L; // > 4 GB
    // Entregar cada trozo de Telegram en cuanto está listo: con 2 MB readRange esperaba
    // cuatro descargas antes de entregar un solo byte a ExoPlayer. Una descarga lenta retenía
    // también los otros tres trozos y vaciaba el búfer, especialmente después de un salto.
    // La ventana de ~40 MB y la concurrencia siguen gestionadas por readAhead.js; aquí solo
    // se evita esa espera adicional. Se mantiene una única respuesta HTTP para todo el rango.
    private static final long BLOCK_BYTES = 512L * 1024L;
    private static final long BIG_BLOCK_BYTES = 512L * 1024L;
    private static final int BLOCKS_AHEAD = 2;
    private static final int BIG_BLOCKS_AHEAD = 2;
    // Cuerpo máximo aceptado en POST /chunk (los bloques son de 512 KB): evita reservar memoria de más
    private static final int MAX_CHUNK_BODY_BYTES = 16 * 1024 * 1024;

    private static class BlockRequest {
        final String requestId;
        final long start;
        final long end;
        final CompletableFuture<Chunk> future;

        BlockRequest(String requestId, long start, long end, CompletableFuture<Chunk> future) {
            this.requestId = requestId;
            this.start = start;
            this.end = end;
            this.future = future;
        }
    }

    private BlockRequest requestBlock(String streamId, long start, long end) {
        String reqId = UUID.randomUUID().toString();
        CompletableFuture<Chunk> future = new CompletableFuture<>();
        pendingChunks.put(reqId, future);
        if (listener != null) listener.onNeedRange(streamId, start, end, reqId);
        return new BlockRequest(reqId, start, end, future);
    }

    /** Marca de "ExoPlayer ya no está": se distingue de un bloque fallido para no reintentarlo. */
    private static final Chunk GONE = new Chunk(new byte[0], 0, false);

    /**
     * Espera el bloque en tramos cortos comprobando entre medias si ExoPlayer ha cerrado la conexión
     * (salto, cambio de pista, reconexión). Antes se esperaba a ciegas hasta 60 s y, al terminar, se
     * pedía otro bloque más de la posición vieja: la descarga anticipada se iba a esa zona y la nueva
     * posición se quedaba sin datos.
     */
    private Chunk awaitBlock(BlockRequest br, Socket socket, InputStream in) {
        long deadline = System.currentTimeMillis() + BLOCK_WAIT_MS;
        while (running) {
            try {
                return br.future.get(POLL_MS, TimeUnit.MILLISECONDS);
            } catch (TimeoutException te) {
                if (clientGone(socket, in)) {
                    pendingChunks.remove(br.requestId);
                    return GONE;
                }
                if (System.currentTimeMillis() >= deadline) break;
            } catch (Exception e) {
                break;
            }
        }
        pendingChunks.remove(br.requestId);
        return null;
    }

    /**
     * true si el otro extremo cerró la conexión. ExoPlayer no envía nada más tras la cabecera, así que
     * una lectura que devuelve -1 (o falla) significa que se ha ido; si vence el tiempo, sigue ahí.
     */
    private static boolean clientGone(Socket socket, InputStream in) {
        if (socket.isClosed()) return true;
        int prev = 0;
        try {
            prev = socket.getSoTimeout();
            socket.setSoTimeout(1);
            int r = in.read();
            return r == -1;
        } catch (SocketTimeoutException e) {
            return false;
        } catch (Exception e) {
            return true;
        } finally {
            try { if (!socket.isClosed()) socket.setSoTimeout(prev); } catch (Exception ignored) {}
        }
    }

    public LocalStreamServer(RangeListener listener) {
        this.listener = listener;
    }

    public synchronized int start() {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            return port;
        }
        try {
            if (workerPool == null || workerPool.isShutdown()) workerPool = newWorkerPool();
            serverSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            port = serverSocket.getLocalPort();
            running = true;
            serverThread = new Thread(this::listenLoop, "TGVideo-LocalStreamServer");
            serverThread.setDaemon(true);
            serverThread.start();
            Log.d(TAG, "LocalStreamServer iniciado en 127.0.0.1:" + port);
            return port;
        } catch (Exception e) {
            Log.e(TAG, "Error iniciando LocalStreamServer", e);
            return -1;
        }
    }

    public synchronized void stop() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {}
        streams.clear();
        cleanPending();
        try {
            workerPool.shutdownNow();
        } catch (Exception ignored) {}
        Log.d(TAG, "LocalStreamServer detenido");
    }

    public void registerStream(String id, long size, String mime, String name) {
        if (id == null) return;
        streams.put(id, new StreamMeta(id, size, mime, name));
        Log.d(TAG, "Stream registrado: id=" + id + " size=" + size + " mime=" + mime);
    }

    public void unregisterStream(String id) {
        if (id != null) {
            streams.remove(id);
        }
    }

    public void putChunk(String requestId, byte[] data) {
        putChunk(requestId, data != null ? new Chunk(data, data.length, false) : EMPTY);
    }

    private void putChunk(String requestId, Chunk chunk) {
        if (requestId == null) { release(chunk); return; }
        CompletableFuture<Chunk> future = pendingChunks.remove(requestId);
        if (future == null || !future.complete(chunk != null ? chunk : EMPTY)) release(chunk); // nadie lo espera ya
    }

    public void failChunk(String requestId) {
        if (requestId == null) return;
        CompletableFuture<Chunk> future = pendingChunks.remove(requestId);
        if (future != null) {
            future.complete(EMPTY);
        }
    }

    public void cleanPending() {
        for (CompletableFuture<Chunk> f : pendingChunks.values()) {
            try { f.complete(EMPTY); } catch (Exception ignored) {}
        }
        pendingChunks.clear();
    }

    private void listenLoop() {
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            try {
                Socket client = serverSocket.accept();
                try {
                    workerPool.execute(() -> handleConnection(client));
                } catch (Exception rejected) {
                    // Nunca dejar una conexión sin atender: se usa un hilo suelto
                    Thread t = new Thread(() -> handleConnection(client), "TGVideo-Stream-extra");
                    t.setDaemon(true);
                    t.start();
                }
            } catch (Exception e) {
                if (!running) break;
            }
        }
    }

    private void handleConnection(Socket socket) {
        try {
            socket.setSoTimeout(60000);
            socket.setTcpNoDelay(true);
            // v0.9.86: con búfer la cabecera se leía byte a byte directamente del socket (una llamada al
            // sistema por byte, en cada petición); con búfer son una o dos lecturas
            InputStream in = new BufferedInputStream(socket.getInputStream(), 4096);
            OutputStream out = socket.getOutputStream();

            ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
            int b;
            int matches = 0;
            while ((b = in.read()) != -1) {
                headerBuf.write(b);
                if ((matches == 0 || matches == 2) && b == '\r') matches++;
                else if ((matches == 1 || matches == 3) && b == '\n') matches++;
                else matches = 0;
                if (matches == 4) break;
            }

            String headerStr = new String(headerBuf.toByteArray(), StandardCharsets.ISO_8859_1);
            String[] lines = headerStr.split("\r\n");
            if (lines.length == 0 || lines[0].isEmpty()) {
                socket.close();
                return;
            }

            String[] parts = lines[0].split(" ");
            if (parts.length < 2) {
                socket.close();
                return;
            }

            String method = parts[0];
            String uri = parts[1];

            if ("OPTIONS".equalsIgnoreCase(method)) {
                String resp = "HTTP/1.1 204 No Content\r\n" +
                        "Access-Control-Allow-Origin: *\r\n" +
                        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                        "Access-Control-Allow-Headers: Content-Type, Range\r\n" +
                        "Access-Control-Max-Age: 600\r\n" +
                        "Content-Length: 0\r\nConnection: close\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            // v0.9.91: canal WebSocket único para recibir los trozos (ver handleWebSocket)
            if ("GET".equalsIgnoreCase(method) && uri.startsWith("/ws")) {
                String wsKey = null;
                boolean upgrade = false;
                for (String line : lines) {
                    String low = line.toLowerCase();
                    if (low.startsWith("sec-websocket-key:")) wsKey = line.substring(18).trim();
                    else if (low.startsWith("upgrade:") && low.contains("websocket")) upgrade = true;
                }
                if (!upgrade || wsKey == null || wsKey.isEmpty()) {
                    String resp = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                    out.flush();
                    socket.close();
                    return;
                }
                handleWebSocket(socket, in, out, wsKey);
                return;
            }

            if ("POST".equalsIgnoreCase(method) && uri.startsWith("/chunk")) {
                int qIdx = uri.indexOf("requestId=");
                String reqId = qIdx != -1 ? uri.substring(qIdx + 10) : "";
                int ampIdx = reqId.indexOf('&');
                if (ampIdx != -1) reqId = reqId.substring(0, ampIdx);

                int contentLength = 0;
                for (String line : lines) {
                    if (line.toLowerCase().startsWith("content-length:")) {
                        try {
                            contentLength = Integer.parseInt(line.substring(15).trim());
                        } catch (NumberFormatException ignored) {}
                    }
                }

                // v0.9.86: el cuerpo se lee directamente en un array del tamaño justo. Antes pasaba por un
                // ByteArrayOutputStream (crece por duplicación) y toByteArray() lo copiaba otra vez: por cada
                // bloque de 512 KB se generaban unos 2 MB de basura, a la velocidad de descarga. En una tele con
                // 1-2 GB de RAM eso es presión constante sobre el recolector de basura.
                byte[] body = new byte[0];
                if (contentLength > 0 && contentLength <= MAX_CHUNK_BODY_BYTES) {
                    body = new byte[contentLength];
                    int readTotal = 0;
                    while (readTotal < contentLength) {
                        int r = in.read(body, readTotal, contentLength - readTotal);
                        if (r == -1) break;
                        readTotal += r;
                    }
                    if (readTotal < contentLength) body = Arrays.copyOf(body, readTotal);
                }

                putChunk(reqId, body);
                String resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            if ("POST".equalsIgnoreCase(method) && uri.startsWith("/error")) {
                int qIdx = uri.indexOf("requestId=");
                String reqId = qIdx != -1 ? uri.substring(qIdx + 10) : "";
                int ampIdx = reqId.indexOf('&');
                if (ampIdx != -1) reqId = reqId.substring(0, ampIdx);
                failChunk(reqId);
                String resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            if (!uri.startsWith("/stream/")) {
                String resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            String pathAfter = uri.substring(8);
            int slashIdx = pathAfter.indexOf('/');
            String streamId = slashIdx != -1 ? pathAfter.substring(0, slashIdx) : pathAfter;

            StreamMeta meta = streams.get(streamId);
            if (meta == null) {
                String resp = "HTTP/1.1 404 Stream Not Found\r\nContent-Length: 0\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            long totalSize = meta.size;
            long start = 0;
            long end = totalSize > 0 ? totalSize - 1 : Long.MAX_VALUE;
            boolean hasRange = false;

            for (String line : lines) {
                if (line.toLowerCase().startsWith("range:")) {
                    hasRange = true;
                    String rVal = line.substring(6).trim();
                    if (rVal.startsWith("bytes=")) {
                        rVal = rVal.substring(6).trim();
                        String[] rParts = rVal.split("-");
                        if (rParts.length > 0 && !rParts[0].isEmpty()) {
                            try {
                                start = Long.parseLong(rParts[0]);
                            } catch (NumberFormatException ignored) {}
                        }
                        if (rParts.length > 1 && !rParts[1].isEmpty()) {
                            try {
                                end = Long.parseLong(rParts[1]);
                            } catch (NumberFormatException ignored) {}
                        }
                    }
                }
            }

            if (totalSize > 0 && start >= totalSize) {
                String resp = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + totalSize + "\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
                socket.close();
                return;
            }

            // Se sirve TODO el rango pedido por la misma conexión (antes se cortaba en 2 MB y ExoPlayer
            // tenía que reconectar y reintentar cada 2 MB: en vídeos de mucho bitrate eso lo trababa).
            // Los bloques se piden por adelantado (en paralelo) y se escriben en orden.
            if (totalSize > 0 && end > totalSize - 1) end = totalSize - 1;
            if (end < start) end = start;
            final boolean bigFile = totalSize > BIG_FILE_BYTES;
            final long blockSize = bigFile ? BIG_BLOCK_BYTES : BLOCK_BYTES;
            final int ahead = bigFile ? BIG_BLOCKS_AHEAD : BLOCKS_AHEAD;
            final long length = end - start + 1;

            StringBuilder sb = new StringBuilder();
            if (hasRange || start > 0) {
                sb.append("HTTP/1.1 206 Partial Content\r\n");
                sb.append("Content-Range: bytes ").append(start).append("-").append(end);
                if (totalSize > 0) sb.append("/").append(totalSize);
                else sb.append("/*");
                sb.append("\r\n");
            } else {
                sb.append("HTTP/1.1 200 OK\r\n");
            }
            sb.append("Content-Type: ").append(meta.mime).append("\r\n");
            if (totalSize > 0) sb.append("Content-Length: ").append(length).append("\r\n");
            sb.append("Accept-Ranges: bytes\r\n");
            sb.append("Access-Control-Allow-Origin: *\r\n");
            sb.append("Connection: close\r\n\r\n");

            java.util.ArrayDeque<BlockRequest> queue = new java.util.ArrayDeque<>();
            long nextStart = start;
            boolean headerSent = false;
            try {
                while (running && !socket.isClosed()) {
                    // Si ExoPlayer ya se fue, no se piden más bloques de esta posición
                    if (headerSent && clientGone(socket, in)) break;
                    // Mantener 'ahead' bloques pedidos por delante
                    while (queue.size() < ahead && nextStart <= end) {
                        // Alinear el final con Telegram también cuando el salto empieza a mitad
                        // de un trozo: así nunca se esperan dos descargas para entregar un bloque.
                        long bEnd = Math.min(end, nextStart + (blockSize - nextStart % blockSize) - 1);
                        queue.add(requestBlock(streamId, nextStart, bEnd));
                        nextStart = bEnd + 1;
                    }
                    BlockRequest br = queue.poll();
                    if (br == null) break;

                    Chunk data = awaitBlock(br, socket, in);
                    // Bloque fallido con ExoPlayer aún conectado: se vuelve a pedir (la capa JS ya
                    // ha reintentado cada trozo; aquí se insiste un par de veces más antes de cortar)
                    for (int attempt = 2; data != GONE && (data == null || data.len == 0)
                            && attempt <= BLOCK_ATTEMPTS && running; attempt++) {
                        data = awaitBlock(requestBlock(streamId, br.start, br.end), socket, in);
                    }
                    if (data == GONE) break;
                    if (data == null || data.len == 0) {
                        if (!headerSent) {
                            String resp = "HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
                            out.flush();
                        }
                        // Cortar la conexión: ExoPlayer reintenta desde donde se quedó
                        break;
                    }
                    if (!headerSent) {
                        out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
                        headerSent = true;
                    }
                    int expected = (int) (br.end - br.start + 1);
                    int got = data.len;
                    try {
                        out.write(data.data, 0, Math.min(got, expected));
                        out.flush();
                    } finally {
                        release(data); // ya escrito: el array vuelve al almacén
                    }
                    if (got < expected) break; // bloque incompleto: se corta y ExoPlayer reintenta
                }
            } finally {
                // ExoPlayer cerró la conexión (salto/parada) o terminó: se descartan los bloques pendientes
                for (BlockRequest br : queue) {
                    CompletableFuture<Chunk> f = pendingChunks.remove(br.requestId);
                    if (f != null) f.complete(EMPTY);
                    else if (br.future.isDone()) release(br.future.getNow(null)); // llegó pero ya no se escribirá
                }
                try { socket.close(); } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
            try { socket.close(); } catch (Exception ignored2) {}
        }
    }

    // ---------------------------------------------------------------------------------------------
    // v0.9.91 — Canal WebSocket para los trozos de vídeo.
    //
    // Antes la capa web entregaba cada trozo de 512 KB con un fetch POST nuevo a /chunk. Medido con ADB (18/12,
    // MiTV): con ExoPlayer el proceso del WebView crecía 20-30 MB por minuto, incluso en pausa, hasta que Android
    // cerraba la app; con ArtPlayer (sin esos POST) se quedaba estable. Ahora la web abre UNA conexión WebSocket
    // y manda por ella, en orden, un texto "C:<requestId>" seguido del binario con los datos, o "E:<requestId>"
    // si el trozo falló. /chunk y /error siguen funcionando como respaldo.
    // ---------------------------------------------------------------------------------------------
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private void handleWebSocket(Socket socket, InputStream in, OutputStream out, String key) {
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            String accept = Base64.encodeToString(
                    sha1.digest((key + WS_GUID).getBytes(StandardCharsets.ISO_8859_1)), Base64.NO_WRAP);
            String resp = "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
            out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            // La conexión vive mientras el vídeo esté abierto, aunque pase un rato sin trozos (pausa)
            socket.setSoTimeout(0);
            Log.d(TAG, "Canal WebSocket de trozos abierto");

            String pendingId = null;
            int msgOpcode = -1;
            byte[] msgBuf = null;
            boolean msgPooled = false;
            int msgLen = 0;
            byte[] mask = new byte[4];

            while (running && !socket.isClosed()) {
                int b0 = in.read();
                if (b0 == -1) break;
                int b1 = in.read();
                if (b1 == -1) break;
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7F;
                if (len == 126) {
                    len = ((long) readByteOrThrow(in) << 8) | readByteOrThrow(in);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | readByteOrThrow(in);
                }
                if (masked) readFully(in, mask, 0, 4);
                if (len < 0 || len > MAX_CHUNK_BODY_BYTES) break;
                int n = (int) len;

                if (opcode >= 0x8) {
                    // Control: cierre, ping o pong (nunca vienen fragmentados)
                    byte[] payload = new byte[n];
                    readFully(in, payload, 0, n);
                    if (masked) unmask(payload, 0, n, mask);
                    if (opcode == 0x8) {
                        writeControlFrame(out, 0x8, payload.length >= 2 ? Arrays.copyOf(payload, 2) : new byte[0]);
                        break;
                    }
                    if (opcode == 0x9) writeControlFrame(out, 0xA, payload);
                    continue;
                }

                if (opcode != 0) {
                    // Primer fragmento (o mensaje completo, lo normal): array del tamaño justo
                    msgOpcode = opcode;
                    // v0.9.94: los datos de vídeo (binario) van a un array reutilizable de 512 KB
                    msgPooled = opcode == 0x2 && n <= POOL_BUF_BYTES;
                    msgBuf = msgPooled ? takeBuffer(n) : new byte[n];
                    msgLen = 0;
                } else {
                    if (msgBuf == null) break; // continuación sin mensaje empezado: protocolo roto
                    int need = msgLen + n;
                    if (need > MAX_CHUNK_BODY_BYTES) break;
                    if (need > msgBuf.length) {
                        // Crecer al doble para no copiar el mensaje entero en cada fragmento
                        int cap = Math.min(MAX_CHUNK_BODY_BYTES, Math.max(need, msgBuf.length * 2));
                        msgBuf = Arrays.copyOf(msgBuf, cap);
                        msgPooled = false; // el array del almacén se queda atrás (lo recoge el recolector)
                    }
                }
                readFully(in, msgBuf, msgLen, n);
                if (masked) unmask(msgBuf, msgLen, n, mask);
                msgLen += n;
                if (!fin) continue;

                byte[] msg = msgBuf;
                int msgSize = msgLen;
                boolean pooled = msgPooled;
                msgBuf = null;
                msgLen = 0;
                msgPooled = false;
                if (msgOpcode == 0x1) {
                    String text = new String(msg, 0, msgSize, StandardCharsets.UTF_8);
                    if (text.startsWith("C:")) {
                        pendingId = text.substring(2);
                    } else if (text.startsWith("E:")) {
                        failChunk(text.substring(2));
                        pendingId = null;
                    }
                } else if (msgOpcode == 0x2) {
                    Chunk chunk = new Chunk(msg, msgSize, pooled);
                    if (pendingId != null) {
                        putChunk(pendingId, chunk);
                        pendingId = null;
                    } else {
                        release(chunk);
                    }
                }
            }
        } catch (Exception e) {
            if (running) Log.w(TAG, "Canal WebSocket de trozos cerrado: " + e.getMessage());
        } finally {
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    private static int readByteOrThrow(InputStream in) throws java.io.IOException {
        int b = in.read();
        if (b == -1) throw new java.io.EOFException("WebSocket cerrado");
        return b;
    }

    private static void readFully(InputStream in, byte[] buf, int off, int len) throws java.io.IOException {
        int done = 0;
        while (done < len) {
            int r = in.read(buf, off + done, len - done);
            if (r == -1) throw new java.io.EOFException("WebSocket cerrado");
            done += r;
        }
    }

    /** Quita la máscara del cliente; la posición de la máscara cuenta desde el inicio de cada fragmento. */
    private static void unmask(byte[] buf, int off, int len, byte[] mask) {
        for (int i = 0; i < len; i++) buf[off + i] ^= mask[i & 3];
    }

    private static void writeControlFrame(OutputStream out, int opcode, byte[] payload) throws java.io.IOException {
        int n = Math.min(payload.length, 125);
        byte[] frame = new byte[2 + n];
        frame[0] = (byte) (0x80 | opcode);
        frame[1] = (byte) n;
        System.arraycopy(payload, 0, frame, 2, n);
        synchronized (out) {
            out.write(frame);
            out.flush();
        }
    }
}