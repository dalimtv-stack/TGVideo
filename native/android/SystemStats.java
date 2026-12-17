package com.tgvideo.app;

import com.getcapacitor.JSObject;

import java.io.BufferedReader;
import java.io.FileReader;
import java.util.HashMap;
import java.util.Map;

/**
 * v0.9.88: datos del sistema para el informe de salud de ExoPlayerPlugin.
 *
 * Lee /proc para ver si un parón coincide con Android recuperando memoria o vaciando disco:
 *  - /proc/meminfo: caché de archivos, datos pendientes de escribir (Dirty) y en escritura (Writeback), swap/zram.
 *  - /proc/pressure/{memory,io,cpu}: presión del núcleo (PSI). No existe en núcleos antiguos o puede estar
 *    bloqueado por SELinux; en ese caso se marca como no disponible.
 *  - /proc/vmstat: recuperación de memoria (kswapd y directa), fallos de página mayores y refaltas de caché,
 *    como diferencia desde el informe anterior.
 *  - /proc/self/status: memoria residente, swap e hilos del propio proceso.
 *
 * Se llama desde el hilo "TGVideoHealth", nunca desde el hilo principal. No lanza excepciones.
 */
public class SystemStats {

    private static final String[] VMSTAT_KEYS = {
        "pgmajfault",          // fallos de página que han tenido que leer de disco
        "pswpin", "pswpout",   // páginas que entran/salen del swap (zram en teles)
        "pgscan_kswapd",       // páginas revisadas por kswapd (recuperación en segundo plano)
        "pgscan_direct",       // páginas revisadas por recuperación directa (el hilo que pide memoria se para)
        "pgsteal_kswapd", "pgsteal_direct",
        "allocstall",          // veces que una petición de memoria se quedó esperando a liberar (núcleos antiguos)
        "allocstall_normal", "allocstall_movable", "allocstall_dma32",
        "workingset_refault",  // páginas de caché expulsadas y vueltas a leer al poco (núcleos antiguos)
        "workingset_refault_file",
        "compact_stall",       // paradas para compactar memoria
        "oom_kill",
    };

    private final Map<String, Long> lastVmstat = new HashMap<>();
    private final Map<String, Long> lastPsiTotal = new HashMap<>();
    private long lastSampleAt = 0;

    /** Olvida los valores anteriores (al empezar un vídeo) para que el primer informe no mezcle sesiones. */
    public synchronized void reset() {
        lastVmstat.clear();
        lastPsiTotal.clear();
        lastSampleAt = 0;
    }

    /** Añade al informe los campos sys*. Tarda pocos ms; lo que no se pueda leer simplemente no aparece. */
    public synchronized void fill(JSObject ev) {
        long now = System.currentTimeMillis();
        long intervalMs = lastSampleAt > 0 ? now - lastSampleAt : 0;
        lastSampleAt = now;
        if (intervalMs > 0) ev.put("sysIntervalMs", intervalMs);

        fillMeminfo(ev);
        fillPressure(ev, "memory", "sysPsiMem");
        fillPressure(ev, "io", "sysPsiIo");
        fillPressure(ev, "cpu", "sysPsiCpu");
        fillVmstat(ev);
        fillSelfStatus(ev);
        fillLoadavg(ev);
    }

    // ---------------- /proc/meminfo ----------------

    private void fillMeminfo(JSObject ev) {
        Map<String, Long> m = readKeyValueKb("/proc/meminfo");
        if (m.isEmpty()) { ev.put("sysMeminfo", "no disponible"); return; }
        putMb(ev, "sysMemFreeMB", m.get("MemFree"));
        putMb(ev, "sysMemAvailableMB", m.get("MemAvailable"));
        putMb(ev, "sysCachedMB", m.get("Cached"));            // caché de archivos
        putMb(ev, "sysBuffersMB", m.get("Buffers"));
        putMb(ev, "sysActiveFileMB", m.get("Active(file)"));
        putMb(ev, "sysInactiveFileMB", m.get("Inactive(file)"));
        putMb(ev, "sysShmemMB", m.get("Shmem"));
        Long dirty = m.get("Dirty");
        Long wb = m.get("Writeback");
        if (dirty != null) ev.put("sysDirtyKB", dirty);       // pendiente de escribir a disco
        if (wb != null) ev.put("sysWritebackKB", wb);         // escribiéndose ahora mismo
        Long swapTotal = m.get("SwapTotal");
        Long swapFree = m.get("SwapFree");
        if (swapTotal != null && swapTotal > 0) {
            putMb(ev, "sysSwapTotalMB", swapTotal);
            if (swapFree != null) putMb(ev, "sysSwapUsedMB", swapTotal - swapFree);
        }
    }

    // ---------------- /proc/pressure/* (PSI) ----------------

    private void fillPressure(JSObject ev, String resource, String prefix) {
        String path = "/proc/pressure/" + resource;
        BufferedReader br = null;
        try {
            br = new BufferedReader(new FileReader(path));
            String line;
            boolean any = false;
            while ((line = br.readLine()) != null) {
                // "some avg10=0.00 avg60=0.00 avg300=0.00 total=12345"
                String[] parts = line.trim().split("\\s+");
                if (parts.length < 2) continue;
                String kind = parts[0]; // some | full
                String tag = "some".equals(kind) ? "Some" : "full".equals(kind) ? "Full" : null;
                if (tag == null) continue;
                for (int i = 1; i < parts.length; i++) {
                    String p = parts[i];
                    int eq = p.indexOf('=');
                    if (eq <= 0) continue;
                    String k = p.substring(0, eq);
                    String v = p.substring(eq + 1);
                    try {
                        if ("avg10".equals(k)) {
                            ev.put(prefix + tag + "10", Double.parseDouble(v)); // % del tiempo parado (últimos 10 s)
                            any = true;
                        } else if ("avg60".equals(k)) {
                            ev.put(prefix + tag + "60", Double.parseDouble(v));
                        } else if ("total".equals(k)) {
                            long total = Long.parseLong(v); // microsegundos acumulados
                            String key = path + ":" + kind;
                            Long prev = lastPsiTotal.get(key);
                            if (prev != null && total >= prev) ev.put(prefix + tag + "Ms", (total - prev) / 1000);
                            lastPsiTotal.put(key, total);
                        }
                    } catch (NumberFormatException ignored) {}
                }
            }
            if (!any) ev.put(prefix, "no disponible");
        } catch (Exception e) {
            ev.put(prefix, "no disponible");
        } finally {
            closeQuietly(br);
        }
    }

    // ---------------- /proc/vmstat ----------------

    private void fillVmstat(JSObject ev) {
        Map<String, Long> m = new HashMap<>();
        BufferedReader br = null;
        try {
            br = new BufferedReader(new FileReader("/proc/vmstat"));
            String line;
            while ((line = br.readLine()) != null) {
                int sp = line.indexOf(' ');
                if (sp <= 0) continue;
                String k = line.substring(0, sp);
                if (!isWantedVmstat(k)) continue;
                try { m.put(k, Long.parseLong(line.substring(sp + 1).trim())); } catch (NumberFormatException ignored) {}
            }
        } catch (Exception e) {
            ev.put("sysVmstat", "no disponible");
            return;
        } finally {
            closeQuietly(br);
        }
        if (m.isEmpty()) { ev.put("sysVmstat", "no disponible"); return; }

        boolean first = lastVmstat.isEmpty();
        long allocStall = 0;
        boolean hasAllocStall = false;
        long refault = 0;
        boolean hasRefault = false;
        for (Map.Entry<String, Long> e : m.entrySet()) {
            String k = e.getKey();
            long v = e.getValue();
            Long prev = lastVmstat.get(k);
            lastVmstat.put(k, v);
            if (first || prev == null || v < prev) continue;
            long d = v - prev;
            if (k.startsWith("allocstall")) { allocStall += d; hasAllocStall = true; continue; }
            if (k.startsWith("workingset_refault")) { refault = Math.max(refault, d); hasRefault = true; continue; }
            switch (k) {
                case "pgmajfault": ev.put("sysMajFaults", d); break;
                case "pswpin": ev.put("sysSwapInPages", d); break;
                case "pswpout": ev.put("sysSwapOutPages", d); break;
                case "pgscan_kswapd": ev.put("sysScanKswapd", d); break;
                case "pgscan_direct": ev.put("sysScanDirect", d); break;
                case "pgsteal_kswapd": ev.put("sysStealKswapd", d); break;
                case "pgsteal_direct": ev.put("sysStealDirect", d); break;
                case "compact_stall": ev.put("sysCompactStall", d); break;
                case "oom_kill": ev.put("sysOomKill", d); break;
                default: break;
            }
        }
        if (hasAllocStall) ev.put("sysAllocStall", allocStall);
        if (hasRefault) ev.put("sysRefaults", refault);
    }

    private static boolean isWantedVmstat(String k) {
        for (String w : VMSTAT_KEYS) if (w.equals(k)) return true;
        return false;
    }

    // ---------------- /proc/self/status y /proc/loadavg ----------------

    private void fillSelfStatus(JSObject ev) {
        BufferedReader br = null;
        try {
            br = new BufferedReader(new FileReader("/proc/self/status"));
            String line;
            while ((line = br.readLine()) != null) {
                if (line.startsWith("VmRSS:")) putMb(ev, "procRssMB", parseKb(line));
                else if (line.startsWith("VmSwap:")) putMb(ev, "procSwapMB", parseKb(line));
                else if (line.startsWith("Threads:")) {
                    try { ev.put("procThreads", Integer.parseInt(line.substring(8).trim())); } catch (NumberFormatException ignored) {}
                }
            }
        } catch (Exception ignored) {
        } finally {
            closeQuietly(br);
        }
    }

    private void fillLoadavg(JSObject ev) {
        BufferedReader br = null;
        try {
            br = new BufferedReader(new FileReader("/proc/loadavg"));
            String line = br.readLine();
            if (line != null) {
                String[] p = line.trim().split("\\s+");
                if (p.length > 0) ev.put("sysLoad1", Double.parseDouble(p[0]));
            }
        } catch (Exception ignored) {
        } finally {
            closeQuietly(br);
        }
    }

    // ---------------- utilidades ----------------

    /** Lee archivos tipo "Clave:   1234 kB" devolviendo kB. */
    private static Map<String, Long> readKeyValueKb(String path) {
        Map<String, Long> out = new HashMap<>();
        BufferedReader br = null;
        try {
            br = new BufferedReader(new FileReader(path));
            String line;
            while ((line = br.readLine()) != null) {
                int c = line.indexOf(':');
                if (c <= 0) continue;
                Long v = parseKb(line);
                if (v != null) out.put(line.substring(0, c).trim(), v);
            }
        } catch (Exception ignored) {
        } finally {
            closeQuietly(br);
        }
        return out;
    }

    private static Long parseKb(String line) {
        int c = line.indexOf(':');
        if (c < 0) return null;
        String rest = line.substring(c + 1).trim();
        int sp = rest.indexOf(' ');
        String n = sp > 0 ? rest.substring(0, sp) : rest;
        try { return Long.parseLong(n); } catch (NumberFormatException e) { return null; }
    }

    private static void putMb(JSObject ev, String key, Long kb) {
        if (kb != null) ev.put(key, kb >> 10);
    }

    private static void closeQuietly(BufferedReader br) {
        if (br == null) return;
        try { br.close(); } catch (Exception ignored) {}
    }
}
