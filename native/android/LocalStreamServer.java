package com.tgvideo.app;

import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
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
    private final Map<String, CompletableFuture<byte[]>> pendingChunks = new ConcurrentHashMap<>();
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
        final CompletableFuture<byte[]> future;

        BlockRequest(String requestId, long start, long end, CompletableFuture<byte[]> future) {
            this.requestId = requestId;
            this.start = start;
            this.end = end;
            this.future = future;
        }
    }

    private BlockRequest requestBlock(String streamId, long start, long end) {
        String reqId = UUID.randomUUID().toString();
        CompletableFuture<byte[]> future = new CompletableFuture<>();
        pendingChunks.put(reqId, future);
        if (listener != null) listener.onNeedRange(streamId, start, end, reqId);
        return new BlockRequest(reqId, start, end, future);
    }

    /** Marca de "ExoPlayer ya no está": se distingue de un bloque fallido para no reintentarlo. */
    private static final byte[] GONE = new byte[0];

    /**
     * Espera el bloque en tramos cortos comprobando entre medias si ExoPlayer ha cerrado la conexión
     * (salto, cambio de pista, reconexión). Antes se esperaba a ciegas hasta 60 s y, al terminar, se
     * pedía otro bloque más de la posición vieja: la descarga anticipada se iba a esa zona y la nueva
     * posición se quedaba sin datos.
     */
    private byte[] awaitBlock(BlockRequest br, Socket socket, InputStream in) {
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
        if (requestId == null) return;
        CompletableFuture<byte[]> future = pendingChunks.remove(requestId);
        if (future != null) {
            future.complete(data != null ? data : new byte[0]);
        }
    }

    public void failChunk(String requestId) {
        if (requestId == null) return;
        CompletableFuture<byte[]> future = pendingChunks.remove(requestId);
        if (future != null) {
            future.complete(new byte[0]);
        }
    }

    public void cleanPending() {
        for (CompletableFuture<byte[]> f : pendingChunks.values()) {
            try { f.complete(new byte[0]); } catch (Exception ignored) {}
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

                    byte[] data = awaitBlock(br, socket, in);
                    // Bloque fallido con ExoPlayer aún conectado: se vuelve a pedir (la capa JS ya
                    // ha reintentado cada trozo; aquí se insiste un par de veces más antes de cortar)
                    for (int attempt = 2; data != GONE && (data == null || data.length == 0)
                            && attempt <= BLOCK_ATTEMPTS && running; attempt++) {
                        data = awaitBlock(requestBlock(streamId, br.start, br.end), socket, in);
                    }
                    if (data == GONE) break;
                    if (data == null || data.length == 0) {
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
                    out.write(data, 0, Math.min(data.length, expected));
                    out.flush();
                    if (data.length < expected) break; // bloque incompleto: se corta y ExoPlayer reintenta
                }
            } finally {
                // ExoPlayer cerró la conexión (salto/parada) o terminó: se descartan los bloques pendientes
                for (BlockRequest br : queue) {
                    CompletableFuture<byte[]> f = pendingChunks.remove(br.requestId);
                    if (f != null) f.complete(new byte[0]);
                }
                try { socket.close(); } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {
            try { socket.close(); } catch (Exception ignored2) {}
        }
    }
}
