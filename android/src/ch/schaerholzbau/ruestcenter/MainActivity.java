package ch.schaerholzbau.ruestcenter;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.View;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Zeigt die Web-App in einer WebView – komplett lokal, ohne Netzwerk.
 * build.py legt Seite und Listen-Reader als eine Datei unter assets/index.html ab (bewusst ohne
 * Unterordner, siehe build.py). Sie wird direkt übergeben (loadDataWithBaseURL); die Basis-Adresse
 * gibt der Seite nur eine feste Herkunft, damit gespeicherte Listen und Abhak-Status
 * (IndexedDB/localStorage) erhalten bleiben. Es wird nie etwas von dieser Adresse geladen.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String BASE_URL = "https://" + HOST + "/";
    private static final String PAGE_ASSET = "index.html";
    private static final int REQUEST_PICK = 1;

    private WebView web;
    private ValueCallback<Uri[]> pickCallback;
    private boolean pageReady;
    private Intent pendingIntent;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.rgb(0xf4, 0xf3, 0xef));
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);

        WebView.setWebContentsDebuggingEnabled(true); // Test-Build: per chrome://inspect untersuchbar
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setUserAgentString(s.getUserAgentString() + " RuestcenterApp/1");
        // Arbeitsordner auf dem Netzlaufwerk; die Seite ist lokal aus der APK, es wird keine fremde Seite geladen
        web.addJavascriptInterface(new SmbBridge(this, web), "AndroidSmb");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Die App navigiert nie weg; externe Links im Browser öffnen
                Uri url = request.getUrl();
                if (!HOST.equals(url.getHost())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url));
                    } catch (ActivityNotFoundException ignored) {
                    }
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showMessage("Die Seite konnte nicht geladen werden: " + error.getDescription() + " (" + error.getErrorCode() + ")");
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                deliverPendingIntent();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pickCallback != null) pickCallback.onReceiveValue(null);
                pickCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Liste öffnen"), REQUEST_PICK);
                    return true;
                } catch (ActivityNotFoundException e) {
                    pickCallback = null;
                    return false;
                }
            }
        });

        pendingIntent = getIntent();
        try {
            String html = new String(readAll(getAssets().open(PAGE_ASSET)), "UTF-8");
            web.loadDataWithBaseURL(BASE_URL, html, "text/html", "UTF-8", null);
        } catch (IOException e) {
            showMessage("App-Dateien fehlen: " + e.getMessage());
        }
    }

    /** Einfache Fehlerseite direkt in der App (statt der Browser-Fehlerseite). */
    private void showMessage(String text) {
        String safe = text.replace("&", "&amp;").replace("<", "&lt;");
        web.loadDataWithBaseURL(null, "<meta name=viewport content='width=device-width'>"
                + "<body style='font-family:sans-serif;padding:24px'><h3>Rüstcenter Listen</h3><p>" + safe + "</p></body>",
                "text/html", "UTF-8", null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        pendingIntent = intent;
        deliverPendingIntent();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQUEST_PICK || pickCallback == null) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) {
                result = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) result[i] = clip.getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        pickCallback.onReceiveValue(result);
        pickCallback = null;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("window.appBack ? appBack() : false", value -> {
            if (!"true".equals(value)) finish();
        });
    }

    /** Per „Öffnen mit…“ oder „Teilen“ erhaltene Dateien an die Web-App übergeben. */
    @SuppressWarnings("deprecation")
    private void deliverPendingIntent() {
        if (!pageReady || pendingIntent == null) return;
        Intent intent = pendingIntent;
        pendingIntent = null;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        for (Uri uri : uris) {
            try {
                byte[] bytes = readAll(getContentResolver().openInputStream(uri));
                String js = "window.openNativeFile(" + JSONObject.quote(displayName(uri)) + ",'"
                        + Base64.encodeToString(bytes, Base64.NO_WRAP) + "')";
                web.evaluateJavascript(js, null);
            } catch (Exception e) {
                Toast.makeText(this, "Datei konnte nicht gelesen werden: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        }
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "liste.cwlm";
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) throw new IOException("kein Zugriff");
        try (InputStream src = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = src.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }
}
