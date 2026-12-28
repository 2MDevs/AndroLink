package com.hummm.percurso;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import java.io.File;
import java.util.Locale;

public class MainActivity extends Activity implements TextToSpeech.OnInitListener {
    static final String ACAO_LOC = "com.hummm.percurso.LOC";
    private static java.lang.ref.WeakReference<MainActivity> atual;
    private static boolean visivel = false;
    private String esperaCli = null;

    /** Chamado pelo leitor de notificações: se o app está aberto, mostra o aviso dentro dele. */
    static boolean emPrimeiroPlano(final org.json.JSONObject cli) {
        final MainActivity a = atual == null ? null : atual.get();
        if (a == null || !visivel || !a.pronto) return false;
        a.runOnUiThread(() -> a.web.evaluateJavascript("window.__locCliente&&window.__locCliente(" + org.json.JSONObject.quote(cli.toString()) + ")", null));
        return true;
    }

    static void roboAviso(final org.json.JSONObject cli) {
        final MainActivity a = atual == null ? null : atual.get();
        if (a == null || !a.pronto) return;
        a.runOnUiThread(() -> a.web.evaluateJavascript("window.__locRobo&&window.__locRobo(" + org.json.JSONObject.quote(cli.toString()) + ")", null));
    }

    /** Push de pedido chegou: se o app está aberto, busca o chamado na hora. */
    static void pedidoPush() {
        final MainActivity a = atual == null ? null : atual.get();
        if (a == null || !a.pronto) return;
        a.runOnUiThread(() -> a.web.evaluateJavascript("window.__pedidoPush&&window.__pedidoPush()", null));
    }

    void tokenPush() {
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken().addOnSuccessListener(t ->
                    getSharedPreferences("percurso", MODE_PRIVATE).edit().putString("fcm", t).apply());
        } catch (Exception e) { }
    }

    void abrirConversa(String cliJson) {
        try {
            org.json.JSONObject c = new org.json.JSONObject(cliJson);
            String tel = c.optString("tel").replaceAll("\\D", "");
            android.app.PendingIntent pi = AvisoNotif.CONVERSAS.get(c.optString("chave"));
            if (pi != null) {
                try {
                    if (Build.VERSION.SDK_INT >= 34) {
                        android.app.ActivityOptions o = android.app.ActivityOptions.makeBasic();
                        o.setPendingIntentBackgroundActivityStartMode(android.app.ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
                        pi.send(this, 0, null, null, null, null, o.toBundle());
                    } else pi.send();
                    return;
                } catch (Exception ignored) {}
            }
            if (!tel.isEmpty()) startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + tel)));
        } catch (Exception ignored) {}
    }

    private static final String HOME = "https://appassets.androidplatform.net/assets/www/index.html";
    private static final int REQ_LOC = 10, REQ_FILE = 11;

    private WebView web;
    private TextToSpeech tts;
    private boolean ttsOk = false;
    private boolean adsIniciado = false;
    private void js(String c) { runOnUiThread(() -> { if (web != null) web.evaluateJavascript(c, null); }); }
    private ValueCallback<Uri[]> fileCb;
    private Uri fotoUri;
    private String geoOrigin;
    private GeolocationPermissions.Callback geoCb;
    private String pendente = null;
    private boolean pronto = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        tokenPush();
        atual = new java.lang.ref.WeakReference<>(this);
        tts = new TextToSpeech(this, this);
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return loader.shouldInterceptRequest(r.getUrl());
            }
            @Override
            public void onPageFinished(WebView v, String url) { pronto = true; entregar(); }
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if ("appassets.androidplatform.net".equals(u.getHost())) return false;
                if (!r.isForMainFrame()) return false; // iframes (ex.: login do Firebase) carregam dentro do app
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                if (temLocal()) { cb.invoke(origin, true, true); return; }
                geoOrigin = origin; geoCb = cb;
                requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOC);
            }
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                Intent cam = null;
                try {
                    File dir = new File(getCacheDir(), "fotos");
                    dir.mkdirs();
                    File f = new File(dir, "nota_" + System.currentTimeMillis() + ".jpg");
                    fotoUri = FileProvider.getUriForFile(MainActivity.this, "com.hummm.percurso.fotos", f);
                    cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                    cam.putExtra(MediaStore.EXTRA_OUTPUT, fotoUri);
                    cam.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Exception e) { cam = null; fotoUri = null; }
                Intent galeria = new Intent(Intent.ACTION_GET_CONTENT);
                galeria.addCategory(Intent.CATEGORY_OPENABLE);
                galeria.setType("image/*");
                Intent go;
                if (cam != null && p.isCaptureEnabled()) go = cam;
                else {
                    go = Intent.createChooser(galeria, "Foto da nota");
                    if (cam != null) go.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{cam});
                }
                try { startActivityForResult(go, REQ_FILE); }
                catch (ActivityNotFoundException e) { fileCb.onReceiveValue(null); fileCb = null; return false; }
                return true;
            }
        });

        web.addJavascriptInterface(new Ponte(), "AndroidTTS");
        lerIntent(getIntent());
        if (b != null) web.restoreState(b); else web.loadUrl(HOME);
        if (!temLocal())
            requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOC);
    }

    @Override
    protected void onPause() { super.onPause(); visivel = false; }

    @Override
    protected void onResume() {
        super.onResume();
        visivel = true;
        Pedidos.limpar(this);
        if (web != null && pronto) web.evaluateJavascript("window.__voltou&&window.__voltou()", null);
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        lerIntent(i);
        entregar();
    }

    private void lerIntent(Intent i) {
        if (i == null) return;
        String a = i.getAction();
        if (ACAO_LOC.equals(a)) {
            String cli = i.getStringExtra("cli");
            if (cli != null) { esperaCli = cli; abrirConversa(cli); }
            return;
        }
        if (Intent.ACTION_VIEW.equals(a) && i.getData() != null) {
            if (Robo.job != null) { esperaCli = Robo.job.cli; Robo.concluir(this); }
            pendente = i.getData().toString();
        }
        else if (Intent.ACTION_SEND.equals(a)) {
            CharSequence t = i.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (t != null) pendente = t.toString();
        }
    }

    private void entregar() {
        if (pronto && esperaCli != null) {
            final String c = esperaCli; esperaCli = null;
            web.evaluateJavascript("window.__esperaLoc&&window.__esperaLoc(" + org.json.JSONObject.quote(c) + ")", null);
        }
        if (!pronto || pendente == null) return;
        final String p = pendente;
        pendente = null;
        web.evaluateJavascript("window.__geoIntent&&window.__geoIntent(" + org.json.JSONObject.quote(p) + ")", null);
    }

    private boolean temLocal() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        if (req == REQ_LOC && geoCb != null) {
            boolean ok = res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED;
            geoCb.invoke(geoOrigin, ok, ok);
            geoCb = null;
        }
    }

    @Override
    protected void onActivityResult(int req, int code, Intent data) {
        if (req != REQ_FILE || fileCb == null) { super.onActivityResult(req, code, data); return; }
        Uri[] out = null;
        if (code == RESULT_OK) {
            if (data != null && data.getData() != null) out = new Uri[]{data.getData()};
            else if (fotoUri != null) out = new Uri[]{fotoUri};
        }
        fileCb.onReceiveValue(out);
        fileCb = null;
    }

    @Override
    public void onInit(int status) {
        if (status == TextToSpeech.SUCCESS) {
            int r = tts.setLanguage(new Locale("pt", "BR"));
            ttsOk = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
            if (!ttsOk) { tts.setLanguage(new Locale("pt")); ttsOk = true; }
        }
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.__onBack?window.__onBack():false", v -> {
            if (!"true".equals(v)) MainActivity.super.onBackPressed();
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

    @Override
    protected void onDestroy() {
        if (tts != null) { tts.stop(); tts.shutdown(); }
        web.destroy();
        super.onDestroy();
    }

    class Ponte {
        @JavascriptInterface public boolean disponivel() { return ttsOk; }
        @JavascriptInterface public String fcm() { tokenPush(); return getSharedPreferences("percurso", MODE_PRIVATE).getString("fcm", ""); }
        @JavascriptInterface public boolean pushPermitido() {
            return Build.VERSION.SDK_INT < 33 || checkSelfPermission("android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED;
        }
        @JavascriptInterface public void pedirPush() {
            runOnUiThread(() -> { if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 13); });
        }
        // Versão instalada do app (para o aviso de atualização)
        // Anúncio premiado (AdMob): carrega, mostra e avisa a página se o motoboy ganhou o prêmio
        @JavascriptInterface public boolean temAnuncio() { return true; }
        @JavascriptInterface public void anuncioPremiado() {
            runOnUiThread(() -> {
                try {
                    if (!adsIniciado) { com.google.android.gms.ads.MobileAds.initialize(MainActivity.this, st -> {}); adsIniciado = true; }
                    com.google.android.gms.ads.rewarded.RewardedAd.load(MainActivity.this, "ca-app-pub-5099029615022149/8008635187",
                        new com.google.android.gms.ads.AdRequest.Builder().build(),
                        new com.google.android.gms.ads.rewarded.RewardedAdLoadCallback() {
                            @Override public void onAdLoaded(com.google.android.gms.ads.rewarded.RewardedAd ad) {
                                final boolean[] ganhou = {false};
                                ad.setFullScreenContentCallback(new com.google.android.gms.ads.FullScreenContentCallback() {
                                    @Override public void onAdDismissedFullScreenContent() { js("window.__premio&&__premio(" + ganhou[0] + ",'')"); }
                                    @Override public void onAdFailedToShowFullScreenContent(com.google.android.gms.ads.AdError e) { js("window.__premio&&__premio(false,'Não deu para mostrar o anúncio')"); }
                                });
                                ad.show(MainActivity.this, item -> ganhou[0] = true);
                            }
                            @Override public void onAdFailedToLoad(com.google.android.gms.ads.LoadAdError e) {
                                js("window.__premio&&__premio(false,'Nenhum anúncio disponível agora. Tente mais tarde.')");
                            }
                        });
                } catch (Exception e) { js("window.__premio&&__premio(false,'Erro ao abrir o anúncio')"); }
            });
        }
        // Planilha do admin: grava no cache e abre "Compartilhar" (Drive, WhatsApp, e-mail, Arquivos)
        @JavascriptInterface public void salvarArquivo(String nome, String conteudo) {
            try {
                File dir = new File(getCacheDir(), "fotos"); dir.mkdirs();
                File f = new File(dir, nome.replaceAll("[^A-Za-z0-9._-]", "_"));
                java.io.FileOutputStream o = new java.io.FileOutputStream(f); o.write(conteudo.getBytes("UTF-8")); o.close();
                Uri u = FileProvider.getUriForFile(MainActivity.this, "com.hummm.percurso.fotos", f);
                Intent i = new Intent(Intent.ACTION_SEND).setType("text/csv").putExtra(Intent.EXTRA_STREAM, u).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(Intent.createChooser(i, "Salvar planilha")));
            } catch (Exception ignored) {}
        }
        @JavascriptInterface public String versao() {
            try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception e) { return ""; }
        }
        // Código do aparelho (ANDROID_ID): usado só para evitar contas repetidas no mesmo celular
        @JavascriptInterface public String aparelho() {
            try { String id = android.provider.Settings.Secure.getString(getContentResolver(), android.provider.Settings.Secure.ANDROID_ID); return id == null ? "" : id; }
            catch (Exception e) { return ""; }
        }
        @JavascriptInterface public void speak(String texto, float rate, boolean urgente) {
            if (!ttsOk) return;
            tts.setSpeechRate(rate);
            tts.speak(texto, urgente ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, "p" + System.nanoTime());
        }
        @JavascriptInterface public void stop() { if (tts != null) tts.stop(); }
        @JavascriptInterface public void clientes(String json) {
            getSharedPreferences("percurso", MODE_PRIVATE).edit().putString("clientes", json).apply();
        }
        @JavascriptInterface public boolean notifAtivo() {
            return androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(MainActivity.this).contains(getPackageName());
        }
        @JavascriptInterface public void abrirNotifConfig() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 12);
                try { startActivity(new Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS")); }
                catch (Exception e) { try { startActivity(new Intent(android.provider.Settings.ACTION_SETTINGS)); } catch (Exception ignored) {} }
            });
        }
        @JavascriptInterface public boolean roboAtivo() { return Robo.ativo(); }
        @JavascriptInterface public String roboLog() { return getSharedPreferences("percurso", MODE_PRIVATE).getString("robo_log", ""); }
        @JavascriptInterface public void abrirAcessibilidade() {
            runOnUiThread(() -> { try { startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)); } catch (Exception ignored) {} });
        }
        @JavascriptInterface public void abrirInfoApp() {
            runOnUiThread(() -> { try { startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) {} });
        }
        @JavascriptInterface public void abrirChat(final String cliJson) { runOnUiThread(() -> abrirConversa(cliJson)); }
        @JavascriptInterface public String pendente() { String p = pendente; pendente = null; return p; }
        @JavascriptInterface public void abrir(final String url) {
            runOnUiThread(() -> {
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
                catch (Exception e) { android.widget.Toast.makeText(MainActivity.this, "WhatsApp não encontrado", android.widget.Toast.LENGTH_SHORT).show(); }
            });
        }
        @JavascriptInterface public void keepAwake(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }
        @JavascriptInterface public void openTtsSettings() {
            runOnUiThread(() -> {
                try { startActivity(new Intent("com.android.settings.TTS_SETTINGS").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
                catch (Exception e) {
                    try { startActivity(new Intent(android.provider.Settings.ACTION_SETTINGS)); } catch (Exception ignored) {}
                }
            });
        }
    }
}
