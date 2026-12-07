package ch.schaerholzbau.ruestcenter;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.hierynomus.msdtyp.AccessMask;
import com.hierynomus.msfscc.fileinformation.FileIdBothDirectoryInformation;
import com.hierynomus.mssmb2.SMB2CreateDisposition;
import com.hierynomus.mssmb2.SMB2ShareAccess;
import com.hierynomus.security.bc.BCSecurityProvider;
import com.hierynomus.smbj.SMBClient;
import com.hierynomus.smbj.SmbConfig;
import com.hierynomus.smbj.auth.AuthenticationContext;
import com.hierynomus.smbj.connection.Connection;
import com.hierynomus.smbj.session.Session;
import com.hierynomus.smbj.share.DiskEntry;
import com.hierynomus.smbj.share.DiskShare;
import com.hierynomus.smbj.share.File;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.EnumSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Zugriff auf den Arbeitsordner auf einem Windows-Netzlaufwerk (SMB 2/3) für die Web-App.
 * Die Seite ruft die Methoden über window.AndroidSmb auf; Ergebnisse kommen asynchron über
 * window.smbCallback(id, {ok: true, ...} | {ok: false, error: "..."}) zurück.
 * Pfade sind relativ zur Freigabe und verwenden "\" als Trenner.
 */
public class SmbBridge {
    private static final String PREFS = "smb";
    private static final String KEY_ALIAS = "ruestcenter-smb";
    private static final String DONE_FOLDER = "Erledigt";
    private static final int MAX_DEPTH = 4;

    private final WebView web;
    private final SharedPreferences prefs;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    public SmbBridge(Context context, WebView web) {
        this.web = web;
        this.prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /* ---------- Einstellungen ---------- */

    @JavascriptInterface
    public String getConfig() {
        JSONObject o = new JSONObject();
        try {
            for (String k : new String[]{"server", "share", "path", "domain", "user"}) o.put(k, prefs.getString(k, ""));
            o.put("hasPassword", prefs.contains("password"));
        } catch (JSONException ignored) {
        }
        return o.toString();
    }

    /** Speichert die Einstellungen; ein leeres Passwort lässt das gespeicherte unverändert. */
    @JavascriptInterface
    public String setConfig(String json) {
        try {
            JSONObject o = new JSONObject(json);
            SharedPreferences.Editor e = prefs.edit();
            for (String k : new String[]{"server", "share", "path", "domain", "user"}) e.putString(k, o.optString(k, "").trim());
            String pw = o.optString("password", "");
            if (!pw.isEmpty()) e.putString("password", encrypt(pw));
            e.apply();
            return "ok";
        } catch (Exception ex) {
            return "Fehler: " + ex.getMessage();
        }
    }

    /* ---------- Aktionen (laufen im Hintergrund) ---------- */

    /** Durchsucht den Arbeitsordner nach .cwlm/.3dlm; Dateien in Unterordnern "Erledigt" sind als erledigt markiert. */
    @JavascriptInterface
    public void scan(String id) {
        run(id, share -> {
            JSONArray files = new JSONArray();
            String root = cleanPath(prefs.getString("path", ""));
            if (!root.isEmpty() && !share.folderExists(root)) throw new IOException("Ordner nicht gefunden: " + root);
            walk(share, root, root, 0, false, files);
            return new JSONObject().put("files", files);
        });
    }

    /** Lädt eine Datei und gibt sie Base64-kodiert zurück. */
    @JavascriptInterface
    public void fetch(String id, String path) {
        run(id, share -> {
            String p = cleanPath(path);
            try (File f = share.openFile(p, EnumSet.of(AccessMask.GENERIC_READ), null, SMB2ShareAccess.ALL,
                    SMB2CreateDisposition.FILE_OPEN, null);
                 InputStream in = f.getInputStream()) {
                return new JSONObject().put("name", name(p)).put("b64", Base64.encodeToString(readAll(in), Base64.NO_WRAP));
            }
        });
    }

    /**
     * Verschiebt eine Liste in den Unterordner "Erledigt" ihres Ordners (done=true) oder wieder zurück.
     * Liefert den neuen Pfad.
     */
    @JavascriptInterface
    public void move(String id, String path, boolean done) {
        run(id, share -> {
            String src = cleanPath(path), dir = parent(src), target;
            if (done) {
                String doneDir = join(dir, DONE_FOLDER);
                if (!share.folderExists(doneDir)) share.mkdir(doneDir);
                target = join(doneDir, name(src));
                if (share.fileExists(target)) target = join(doneDir, withSuffix(name(src), " (" + System.currentTimeMillis() / 1000 + ")"));
            } else {
                if (!name(dir).equalsIgnoreCase(DONE_FOLDER)) throw new IOException("Liste liegt nicht in einem Ordner „Erledigt“");
                target = join(parent(dir), name(src));
                if (share.fileExists(target)) throw new IOException("Im Arbeitsordner gibt es bereits eine Datei „" + name(src) + "“");
            }
            try (DiskEntry e = share.open(src, EnumSet.of(AccessMask.DELETE, AccessMask.GENERIC_READ), null,
                    SMB2ShareAccess.ALL, SMB2CreateDisposition.FILE_OPEN, null)) {
                e.rename(target, false);
            }
            return new JSONObject().put("path", target);
        });
    }

    /* ---------- Hilfsfunktionen ---------- */

    private interface ShareTask {
        JSONObject apply(DiskShare share) throws Exception;
    }

    private void run(String id, ShareTask task) {
        worker.execute(() -> {
            JSONObject result;
            try {
                String server = prefs.getString("server", ""), shareName = prefs.getString("share", "");
                if (server.isEmpty() || shareName.isEmpty()) throw new IOException("Arbeitsordner ist nicht eingerichtet");
                SmbConfig cfg = SmbConfig.builder()
                        .withSecurityProvider(new BCSecurityProvider())
                        .withTimeout(20, TimeUnit.SECONDS)
                        .withSoTimeout(30, TimeUnit.SECONDS)
                        .build();
                try (SMBClient client = new SMBClient(cfg); Connection conn = client.connect(server)) {
                    String pw = prefs.contains("password") ? decrypt(prefs.getString("password", "")) : "";
                    AuthenticationContext auth = new AuthenticationContext(prefs.getString("user", ""), pw.toCharArray(), prefs.getString("domain", ""));
                    Session session = conn.authenticate(auth);
                    try (DiskShare share = (DiskShare) session.connectShare(shareName)) {
                        result = task.apply(share);
                    }
                }
                result.put("ok", true);
            } catch (Throwable t) {
                result = new JSONObject();
                try {
                    result.put("ok", false).put("error", describe(t));
                } catch (JSONException ignored) {
                }
            }
            final String js = "window.smbCallback && window.smbCallback(" + JSONObject.quote(id) + "," + result + ")";
            web.post(() -> web.evaluateJavascript(js, null));
        });
    }

    private static void walk(DiskShare share, String root, String dir, int depth, boolean inDone, JSONArray out) throws JSONException {
        for (FileIdBothDirectoryInformation f : share.list(dir)) {
            String n = f.getFileName();
            if (n.equals(".") || n.equals("..")) continue;
            String p = join(dir, n);
            boolean isDir = (f.getFileAttributes() & 0x10) != 0; // FILE_ATTRIBUTE_DIRECTORY
            if (isDir) {
                boolean done = n.equalsIgnoreCase(DONE_FOLDER);
                if (inDone || depth >= MAX_DEPTH) continue;
                walk(share, root, p, depth + 1, done, out);
            } else if (n.toLowerCase().endsWith(".cwlm") || n.toLowerCase().endsWith(".3dlm")) {
                String rel = p.length() > root.length() && !root.isEmpty() ? p.substring(root.length() + 1) : p;
                String folder = parent(rel);
                if (inDone) folder = parent(folder);
                out.put(new JSONObject()
                        .put("path", p).put("name", n).put("folder", folder)
                        .put("size", f.getEndOfFile()).put("mtime", f.getLastWriteTime().toEpochMillis())
                        .put("done", inDone));
            }
        }
    }

    private static String describe(Throwable t) {
        String m = t.getMessage();
        String s = t.getClass().getSimpleName() + (m != null ? ": " + m : "");
        if (s.contains("STATUS_LOGON_FAILURE")) return "Anmeldung fehlgeschlagen – Benutzer, Passwort oder Domäne prüfen";
        if (s.contains("STATUS_BAD_NETWORK_NAME")) return "Freigabe nicht gefunden – Freigabename prüfen";
        if (s.contains("STATUS_ACCESS_DENIED")) return "Zugriff verweigert – Rechte auf dem Ordner prüfen";
        if (t instanceof java.net.UnknownHostException) return "Server nicht gefunden – Name oder IP-Adresse prüfen (WLAN im Firmennetz?)";
        if (t instanceof java.net.SocketTimeoutException || t instanceof java.net.ConnectException)
            return "Server nicht erreichbar – WLAN im Firmennetz? (" + s + ")";
        return s;
    }

    static String cleanPath(String p) {
        if (p == null) return "";
        p = p.replace('/', '\\');
        while (p.startsWith("\\")) p = p.substring(1);
        while (p.endsWith("\\")) p = p.substring(0, p.length() - 1);
        return p;
    }

    static String join(String a, String b) {
        return a.isEmpty() ? b : a + "\\" + b;
    }

    static String parent(String p) {
        int i = p.lastIndexOf('\\');
        return i < 0 ? "" : p.substring(0, i);
    }

    static String name(String p) {
        return p.substring(p.lastIndexOf('\\') + 1);
    }

    static String withSuffix(String file, String suffix) {
        int dot = file.lastIndexOf('.');
        return dot < 0 ? file + suffix : file.substring(0, dot) + suffix + file.substring(dot);
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toByteArray();
    }

    /* ---------- Passwort mit dem Android-Schlüsselspeicher verschlüsseln ---------- */

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build());
            kg.generateKey();
        }
        return (SecretKey) ks.getKey(KEY_ALIAS, null);
    }

    private static String encrypt(String plain) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key());
        byte[] ct = c.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(c.getIV(), Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP);
    }

    private static String decrypt(String stored) throws Exception {
        String[] parts = stored.split(":", 2);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        return new String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }
}
