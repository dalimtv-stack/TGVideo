// scripts/prepare-android.js
// Configura automáticamente AndroidManifest.xml, banners 16:9, aceleración de hardware,
// WebSettings, FileProvider, dependencias Media3 y plugins nativos
// (ExoPlayer, AppUpdater, StreamSniffer y CleanWebView).
import fs from 'fs';
import path from 'path';

const ANDROID_RES = path.resolve('android/app/src/main/res');
const MANIFEST_PATH = path.resolve('android/app/src/main/AndroidManifest.xml');
const BUILD_GRADLE_PATH = path.resolve('android/app/build.gradle');

// Clases Java de plugins nativos (carpeta native/android/) que se copian y registran en MainActivity.
const NATIVE_JAVA_FILES = [
  'AppUpdaterPlugin.java',
  'LocalStreamServer.java',
  'ExoPlayerPlugin.java',
  'DiskBuffer.java',
  'SystemStats.java',
  'AudioOutputConfig.java',
  'DisplayModeMatcher.java',
  'StreamSnifferPlugin.java',
  'CleanWebViewPlugin.java',
];
// Plugins Capacitor que deben registrarse con registerPlugin(...) en MainActivity.
const REGISTERED_PLUGINS = ['AppUpdaterPlugin', 'ExoPlayerPlugin', 'StreamSnifferPlugin', 'CleanWebViewPlugin'];

function ensureNativePlugins() {
  const javaDir = path.resolve('android/app/src/main/java/com/tgvideo/app');
  if (!fs.existsSync(javaDir)) {
    fs.mkdirSync(javaDir, { recursive: true });
  }

  // 1-4. Clases Java nativas (AppUpdater, LocalStreamServer, ExoPlayer, StreamSniffer)
  for (const file of NATIVE_JAVA_FILES) {
    const src = path.resolve('native/android', file);
    if (fs.existsSync(src)) {
      fs.writeFileSync(path.join(javaDir, file), fs.readFileSync(src, 'utf-8'), 'utf-8');
      console.log(`[prepare-android] ${file} inyectado con éxito.`);
    } else {
      console.warn(`[prepare-android] No se encontró native/android/${file}.`);
    }
  }

  // 5. Layout de ExoPlayer
  const layoutDir = path.join(ANDROID_RES, 'layout');
  if (!fs.existsSync(layoutDir)) {
    fs.mkdirSync(layoutDir, { recursive: true });
  }
  const layoutSrc = path.resolve('native/android/exo_player_layout.xml');
  if (fs.existsSync(layoutSrc)) {
    fs.writeFileSync(path.join(layoutDir, 'exo_player_layout.xml'), fs.readFileSync(layoutSrc, 'utf-8'), 'utf-8');
    console.log('[prepare-android] exo_player_layout.xml inyectado con éxito.');
  }
}

function ensureMedia3Dependencies() {
  if (!fs.existsSync(BUILD_GRADLE_PATH)) {
    return;
  }
  let gradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf-8');
  const media3Version = '1.11.1';
  if (!gradle.includes('androidx.media3:media3-exoplayer')) {
    const media3Deps = `
    // AndroidX Media3 ExoPlayer para reproducción nativa y Android TV (versión más reciente)
    implementation 'androidx.media3:media3-exoplayer:${media3Version}'
    implementation 'androidx.media3:media3-ui:${media3Version}'
    implementation 'androidx.media3:media3-common:${media3Version}'
    implementation 'androidx.media3:media3-exoplayer-hls:${media3Version}'
`;
    gradle = gradle.replace(/dependencies\s*\{/, 'dependencies {' + media3Deps);
    fs.writeFileSync(BUILD_GRADLE_PATH, gradle, 'utf-8');
    console.log(`[prepare-android] Dependencias AndroidX Media3 (${media3Version}) inyectadas en build.gradle.`);
  } else {
    gradle = gradle.replace(/implementation\s+['"]androidx\.media3:media3-exoplayer:[^'"]+['"]/g, `implementation 'androidx.media3:media3-exoplayer:${media3Version}'`);
    gradle = gradle.replace(/implementation\s+['"]androidx\.media3:media3-ui:[^'"]+['"]/g, `implementation 'androidx.media3:media3-ui:${media3Version}'`);
    gradle = gradle.replace(/implementation\s+['"]androidx\.media3:media3-common:[^'"]+['"]/g, `implementation 'androidx.media3:media3-common:${media3Version}'`);
    gradle = gradle.replace(/implementation\s+['"]androidx\.media3:media3-exoplayer-hls:[^'"]+['"]/g, `implementation 'androidx.media3:media3-exoplayer-hls:${media3Version}'`);
    if (!gradle.includes('androidx.media3:media3-exoplayer-hls')) {
      // Soporte HLS (.m3u8) para los directos de Eventos
      gradle = gradle.replace(/dependencies\s*\{/, `dependencies {\n    implementation 'androidx.media3:media3-exoplayer-hls:${media3Version}'`);
    }
    fs.writeFileSync(BUILD_GRADLE_PATH, gradle, 'utf-8');
    console.log(`[prepare-android] Dependencias AndroidX Media3 actualizadas a (${media3Version}) en build.gradle.`);
  }
}

// androidx.webkit: permite inyectar el limpiador de publicidad en todos los marcos (iframes incluidos)
// del visor nativo de webs de Eventos (CleanWebViewPlugin).
function ensureWebkitDependency() {
  if (!fs.existsSync(BUILD_GRADLE_PATH)) return;
  let gradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf-8');
  if (gradle.includes('androidx.webkit:webkit')) return;
  gradle = gradle.replace(/dependencies\s*\{/, "dependencies {\n    implementation 'androidx.webkit:webkit:1.12.1'");
  fs.writeFileSync(BUILD_GRADLE_PATH, gradle, 'utf-8');
  console.log('[prepare-android] Dependencia androidx.webkit inyectada en build.gradle.');
}

function ensureFilePathsXml() {
  const xmlDir = path.join(ANDROID_RES, 'xml');
  if (!fs.existsSync(xmlDir)) {
    fs.mkdirSync(xmlDir, { recursive: true });
  }
  const fp = path.join(xmlDir, 'file_paths.xml');
  const content = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-cache-path name="external_cache" path="." />
    <cache-path name="cache" path="." />
</paths>
`;
  fs.writeFileSync(fp, content, 'utf-8');
  console.log('[prepare-android] file_paths.xml creado para FileProvider.');
}

function configureManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.log('[prepare-android] AndroidManifest.xml no encontrado. Ejecuta primero "npx cap add android".');
    return;
  }

  let m = fs.readFileSync(MANIFEST_PATH, 'utf-8');

  // 1. Features Leanback
  if (!m.includes('android.software.leanback')) {
    m = m.replace(
      /(<manifest[^>]*>)/,
      '$1\n    <uses-feature android:name="android.software.leanback" android:required="false" />\n    <uses-feature android:name="android.hardware.touchscreen" android:required="false" />'
    );
  }

  // 2b. Más memoria para el búfer de ExoPlayer (bigTargetBufferBytes usa 1/3 del heap)
  if (!m.includes('android:largeHeap=')) {
    m = m.replace('<application', '<application android:largeHeap="true"');
  }

  // 2. Banner, cleartext y aceleración por hardware en <application>
  if (!m.includes('android:banner=')) {
    m = m.replace('<application', '<application android:banner="@drawable/banner" android:logo="@drawable/banner" android:usesCleartextTraffic="true" android:hardwareAccelerated="true"');
  } else {
    if (!m.includes('android:usesCleartextTraffic=')) {
      m = m.replace('<application', '<application android:usesCleartextTraffic="true"');
    }
    if (!m.includes('android:hardwareAccelerated=')) {
      m = m.replace('<application', '<application android:hardwareAccelerated="true"');
    }
  }

  // 3. Banner e icono en MainActivity
  m = m.replace(/<activity\b[^>]*MainActivity[^>]*>/, (tag) => {
    if (!tag.includes('android:banner=')) {
      tag = tag.replace(/>$/, ' android:banner="@drawable/banner" android:icon="@drawable/banner" android:logo="@drawable/banner">');
    } else if (!tag.includes('android:icon=')) {
      tag = tag.replace(/>$/, ' android:icon="@drawable/banner">');
    }
    return tag;
  });

  // 4. Intent filter LEANBACK_LAUNCHER
  if (!m.includes('LEANBACK_LAUNCHER')) {
    const leanbackFilter = `            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LEANBACK_LAUNCHER" />
            </intent-filter>`;
    m = m.replace(/(<intent-filter\b[\s\S]*?android\.intent\.category\.LAUNCHER[\s\S]*?<\/intent-filter>)/, `${leanbackFilter}\n$1`);
  }

  // 5. Permisos para actualización de APK
  if (!m.includes('REQUEST_INSTALL_PACKAGES')) {
    m = m.replace('</manifest>', '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n</manifest>');
  }

  // 6. FileProvider para instalar APK descargada
  if (!m.includes('${applicationId}.fileprovider') && !m.includes('androidx.core.content.FileProvider')) {
    const providerXml = `        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>`;
    m = m.replace('</application>', `${providerXml}\n    </application>`);
  }

  fs.writeFileSync(MANIFEST_PATH, m, 'utf-8');
  console.log('[prepare-android] AndroidManifest.xml configurado correctamente para Android TV e instalador.');
}

function copyBanners() {
  const candidates = [
    'public/icons/icon-landscape.alt2.png',
    'public/icons/icon-landscape.alt.png',
    'public/icons/icon-landscape.png'
  ];

  const bannerSrc = candidates.find(c => fs.existsSync(path.resolve(c)));
  if (!bannerSrc) {
    console.warn('[prepare-android] No se encontró imagen de banner en public/icons/');
    return;
  }

  const srcBuffer = fs.readFileSync(path.resolve(bannerSrc));
  const folders = [
    'drawable',
    'drawable-mdpi',
    'drawable-tvdpi',
    'drawable-hdpi',
    'drawable-xhdpi',
    'drawable-xxhdpi',
    'drawable-xxxhdpi',
    'mipmap-mdpi',
    'mipmap-tvdpi',
    'mipmap-hdpi',
    'mipmap-xhdpi',
    'mipmap-xxhdpi',
    'mipmap-xxxhdpi'
  ];

  folders.forEach(folder => {
    const targetDir = path.join(ANDROID_RES, folder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    fs.writeFileSync(path.join(targetDir, 'banner.png'), srcBuffer);
    fs.writeFileSync(path.join(targetDir, 'tv_banner.png'), srcBuffer);
  });

  console.log(`[prepare-android] Banners 16:9 inyectados desde ${bannerSrc} en carpetas de recursos.`);
}

function configureStyles() {
  const stylePaths = [
    path.join(ANDROID_RES, 'values/styles.xml'),
    path.join(ANDROID_RES, 'values-night/styles.xml')
  ];

  stylePaths.forEach(sp => {
    if (fs.existsSync(sp)) {
      let st = fs.readFileSync(sp, 'utf-8');
      if (st.includes('android:windowBackground')) {
        st = st.replace(/<item name="android:windowBackground">[^<]+<\/item>/, '<item name="android:windowBackground">@android:color/black</item>');
      } else {
        st = st.replace('</style>', '    <item name="android:windowBackground">@android:color/black</item>\n    </style>');
      }
      fs.writeFileSync(sp, st, 'utf-8');
    }
  });
  console.log('[prepare-android] Fondo negro configurado en styles.xml.');
}

function configureMainActivity() {
  const javaDir = path.resolve('android/app/src/main/java');
  if (!fs.existsSync(javaDir)) return;

  function findMainActivity(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const found = findMainActivity(full);
        if (found) return found;
      } else if (ent.name === 'MainActivity.java') {
        return full;
      }
    }
    return null;
  }

  const mainPath = findMainActivity(javaDir);
  if (!mainPath) return;

  let content = fs.readFileSync(mainPath, 'utf-8');

  // Registrar plugins (AppUpdater, ExoPlayer, StreamSniffer) antes de super.onCreate si aún no lo están
  const missingPlugins = REGISTERED_PLUGINS.filter((p) => !content.includes(`${p}.class`));
  if (missingPlugins.length > 0) {
    const registerLines = missingPlugins.map((p) => `        registerPlugin(${p}.class);`).join('\n');
    if (content.includes('super.onCreate(savedInstanceState);')) {
      // MainActivity ya tiene onCreate (ejecuciones previas): se añaden solo los plugins que faltan
      content = content.replace('super.onCreate(savedInstanceState);', `${registerLines}\n        super.onCreate(savedInstanceState);`);
    } else if (content.includes('public class MainActivity extends BridgeActivity {')) {
      const onCreateReplacement = `public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
${registerLines}
        super.onCreate(savedInstanceState);
    }`;
      content = content.replace('public class MainActivity extends BridgeActivity {', onCreateReplacement);
    }
    console.log(`[prepare-android] Plugins registrados en MainActivity: ${missingPlugins.join(', ')}.`);
  }

  // WebSettings para reproducción de medios sin bloqueo, soporte óptimo de WebView y control de escala en Android TV
  if (!content.includes('setMediaPlaybackRequiresUserGesture(false)')) {
    const webSettingsCode = `
        if (getBridge() != null && getBridge().getWebView() != null) {
            android.webkit.WebSettings ws = getBridge().getWebView().getSettings();
            ws.setJavaScriptEnabled(true);
            ws.setDomStorageEnabled(true);
            ws.setMediaPlaybackRequiresUserGesture(false);
            ws.setAllowFileAccess(true);
            ws.setAllowContentAccess(true);
            ws.setTextZoom(100);
            getBridge().getWebView().setBackgroundColor(android.graphics.Color.BLACK);
        }`;

    if (content.includes('super.onCreate(savedInstanceState);')) {
      const hwCode = `\n        getWindow().setFlags(android.view.WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED, android.view.WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);`;
      content = content.replace('super.onCreate(savedInstanceState);', `super.onCreate(savedInstanceState);${hwCode}${webSettingsCode}`);
    }
  }

  // dispatchKeyEvent para mandos de Android TV
  if (!content.includes('dispatchKeyEvent')) {
    const dispatchMethod = `
    @Override
    public boolean dispatchKeyEvent(android.view.KeyEvent event) {
        int action = event.getAction();
        int keyCode = event.getKeyCode();
        // Tecla Menú (tres rayas) de Fire TV / Android TV: se avisa a la web con un evento propio
        if (keyCode == android.view.KeyEvent.KEYCODE_MENU) {
            if (action == android.view.KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0 &&
                getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript("window.dispatchEvent(new CustomEvent('tgvideo:menukey'))", null);
            }
            return true;
        }
        if (action == android.view.KeyEvent.ACTION_DOWN) {
            if (keyCode == android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_PLAY ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_PAUSE ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_REWIND ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_NEXT ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_STEP_FORWARD ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_STEP_BACKWARD ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD ||
                keyCode == android.view.KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD) {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().dispatchKeyEvent(event);
                    return true;
                }
            }
        }
        return super.dispatchKeyEvent(event);
    }
`;
    const lastBrace = content.lastIndexOf('}');
    if (lastBrace !== -1) {
      content = content.slice(0, lastBrace) + dispatchMethod + content.slice(lastBrace);
    }
  }

  fs.writeFileSync(mainPath, content, 'utf-8');
  console.log('[prepare-android] MainActivity.java configurado (Plugins, WebSettings, dispatchKeyEvent).');
}

try {
  ensureNativePlugins();
  ensureMedia3Dependencies();
  ensureWebkitDependency();
  ensureFilePathsXml();
  configureManifest();
  copyBanners();
  configureStyles();
  configureMainActivity();
  console.log('[prepare-android] Preparación para Android completada con éxito.');
} catch (err) {
  console.error('[prepare-android] Error:', err);
}
