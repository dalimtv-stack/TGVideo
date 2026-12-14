// src/upload/videoProbe.js
// Lee duración, dimensiones y una miniatura de un vídeo antes de subirlo a Telegram.
// Archivos locales: <video> + canvas, sin cargar el archivo entero. Archivos remotos (Jellyfin/URL):
// usa los datos que ya conoce el RemoteFile, sin descargar nada. Lo usa adminUpload.js.

export async function probeVideo(file, timeoutMs = 8000) {
  // Archivo remoto (Jellyfin o URL directa): datos conocidos sin abrir el vídeo ni descargarlo
  if (file?.isRemote && typeof file.probe === 'function') {
    return file.probe().catch(() => ({ duration: 0, width: 0, height: 0, thumb: null }));
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { clearTimeout(timer); } catch (_) {}
      try { video.removeAttribute('src'); video.load(); } catch (_) {}
      try { if (url) URL.revokeObjectURL(url); } catch (_) {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ duration: 0, width: 0, height: 0, thumb: null });
    }, timeoutMs);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    let url = '';
    try {
      url = URL.createObjectURL(file);
    } catch (_) {
      return finish({ duration: 0, width: 0, height: 0, thumb: null });
    }
    video.onerror = () => {
      finish({ duration: 0, width: 0, height: 0, thumb: null });
    };
    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      if (!width || !height) {
        return finish({ duration, width, height, thumb: null });
      }
      const seekTime = Math.min(Math.max(1, Math.floor((duration || 10) * 0.1)), 15);
      try {
        video.currentTime = seekTime;
      } catch (_) {
        return finish({ duration, width, height, thumb: null });
      }
    };
    video.onseeked = () => {
      try {
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (w && h) {
          const maxDim = 320;
          let tw = w;
          let th = h;
          if (tw > th && tw > maxDim) {
            th = Math.round((th * maxDim) / tw);
            tw = maxDim;
          } else if (th > maxDim) {
            tw = Math.round((tw * maxDim) / th);
            th = maxDim;
          }
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, tw, th);
            canvas.toBlob((blob) => {
              if (blob) {
                // GramJS uploads.ts espera un objeto File del navegador
                const thumbFile = new File([blob], 'thumb.jpg', { type: 'image/jpeg' });
                return finish({ duration: Math.round(video.duration || 0), width: w, height: h, thumb: thumbFile });
              }
              finish({ duration: Math.round(video.duration || 0), width: w, height: h, thumb: null });
            }, 'image/jpeg', 0.8);
            return;
          }
        }
      } catch (_) {}
      finish({ duration: Math.round(video.duration || 0), width: video.videoWidth || 0, height: video.videoHeight || 0, thumb: null });
    };
    try {
      video.src = url;
    } catch (_) {
      finish({ duration: 0, width: 0, height: 0, thumb: null });
    }
  });
}
