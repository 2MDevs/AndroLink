package com.hummm.percurso;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.ActivityOptions;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Path;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** Robô de acessibilidade: abre a conversa do cliente, toca na localização e entrega ao Percurso. */
public class Robo extends AccessibilityService {
    static Robo eu;
    static Job job;
    static final long LIMITE = 25000;

    static class Job { String cli, chave, tel; PendingIntent pi; long t0, ultimo; int etapa, tentativas; StringBuilder passos = new StringBuilder(); }

    private final Handler h = new Handler(Looper.getMainLooper());
    private boolean agendado = false;
    private static final int CI = Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE;
    private static final Pattern LOC = Pattern.compile("localiza[cç][aã]o|location|ubicaci[oó]n|📍", CI);
    private static final Pattern ID_LOC = Pattern.compile(".*(location|map_|_map|mapview|map_frame|live_loc).*", CI);
    private static final Pattern ABRIR = Pattern.compile("abrir (em|com|no)|obter (rota|dire)|como chegar|^rotas?$|^dire[cç][oõ]es$|directions|open (in|with)|navegar|google maps|ver no mapa|ver rota", CI);
    private static final Pattern MAIS = Pattern.compile("mais op[cç][oõ]es|more options|^mais$", CI);
    private static final Pattern NOSSO = Pattern.compile("^percurso", CI);
    private static final Pattern UMAVEZ = Pattern.compile("s[oó] (uma|desta) vez|apenas (uma|desta) vez|somente (uma|desta) vez|just once|^uma vez$|esta vez", CI);

    @Override protected void onServiceConnected() { eu = this; log(this, "robô ligado"); }
    @Override public boolean onUnbind(Intent i) { eu = null; return super.onUnbind(i); }
    @Override public void onInterrupt() {}
    static boolean ativo() { return eu != null; }

    static void iniciar(Context ctx, String cli, String chave, PendingIntent pi, String tel) {
        final Robo r = eu;
        if (r == null) return;
        final Job j = new Job();
        j.cli = cli; j.chave = chave; j.pi = pi; j.tel = tel; j.t0 = System.currentTimeMillis();
        job = j;
        r.h.post(() -> r.abrirChat(j));
        r.h.postDelayed(() -> r.tempoEsgotado(j), LIMITE);
    }

    static void concluir(Context ctx) {
        Job j = job;
        if (j == null) return;
        job = null;
        log(ctx, "OK em " + (System.currentTimeMillis() - j.t0) / 1000 + "s: " + j.passos);
    }

    private void abrirChat(Job j) {
        j.passos.append("abrir conversa; ");
        try {
            if (j.pi != null) {
                if (Build.VERSION.SDK_INT >= 34) {
                    ActivityOptions o = ActivityOptions.makeBasic();
                    o.setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
                    j.pi.send(this, 0, null, null, null, null, o.toBundle());
                } else j.pi.send();
                return;
            }
        } catch (Exception e) { j.passos.append("notificação falhou; "); }
        if (j.tel != null && !j.tel.isEmpty()) {
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + j.tel)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
            catch (Exception e) { j.passos.append("wa.me falhou; "); }
        }
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent e) {
        if (job == null || agendado) return;
        agendado = true;
        h.postDelayed(() -> { agendado = false; examinar(); }, 350);
    }

    private void examinar() {
        Job j = job;
        if (j == null) return;
        long agora = System.currentTimeMillis();
        if (agora - j.t0 > LIMITE) return;
        AccessibilityNodeInfo raiz = getRootInActiveWindow();
        if (raiz == null) return;
        String pkg = String.valueOf(raiz.getPackageName());
        if (pkg.equals(getPackageName())) return;

        if (pkg.startsWith("com.whatsapp")) {
            if (j.etapa == 0) {
                AccessibilityNodeInfo m = ultimaLocalizacao(raiz);
                if (m != null && agora - j.ultimo > 1200) {
                    j.passos.append("toque na localização; ");
                    clicar(m); j.etapa = 1; j.ultimo = agora;
                }
                return;
            }
            if (agora - j.ultimo < 1200) return;
            AccessibilityNodeInfo b = achar(raiz, ABRIR);
            if (b != null) { j.passos.append("toque em '" + rotulo(b) + "'; "); clicar(b); j.etapa = 2; j.ultimo = agora; return; }
            if (j.etapa == 1 && agora - j.ultimo > 2500) {
                AccessibilityNodeInfo mais = achar(raiz, MAIS);
                if (mais != null && j.tentativas < 1) { j.tentativas++; j.passos.append("menu; "); clicar(mais); j.ultimo = agora; return; }
                AccessibilityNodeInfo m = ultimaLocalizacao(raiz);
                if (m != null && j.tentativas < 2) { j.tentativas++; j.passos.append("toque de novo; "); clicar(m); j.ultimo = agora; }
            }
            return;
        }
        // Tela "Abrir com" do Android
        if (j.etapa < 1 || pkg.equals("com.android.systemui")) return;
        AccessibilityNodeInfo nosso = achar(raiz, NOSSO);
        if (nosso != null && agora - j.ultimo > 700) { j.passos.append("escolher Percurso; "); clicar(nosso); j.etapa = 3; j.ultimo = agora; h.postDelayed(this::examinar, 700); return; }
        if (j.etapa == 3) {
            AccessibilityNodeInfo u = achar(raiz, UMAVEZ);
            if (u != null && agora - j.ultimo > 500) { j.passos.append("só uma vez; "); clicar(u); j.ultimo = agora; }
        }
    }

    private AccessibilityNodeInfo ultimaLocalizacao(AccessibilityNodeInfo raiz) {
        List<AccessibilityNodeInfo> c = new ArrayList<>();
        coletar(raiz, c, 0);
        Rect tela = new Rect(); raiz.getBoundsInScreen(tela);
        AccessibilityNodeInfo melhor = null; int fundo = -1;
        for (AccessibilityNodeInfo n : c) {
            Rect r = new Rect(); n.getBoundsInScreen(r);
            if (r.top < tela.top + tela.height() * 0.10) continue; // barra do topo
            if (r.bottom > fundo) { fundo = r.bottom; melhor = n; }
        }
        return melhor;
    }

    private void coletar(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> out, int prof) {
        if (n == null || prof > 40) return;
        CharSequence d = n.getContentDescription(), t = n.getText();
        String id = n.getViewIdResourceName();
        boolean m = (d != null && LOC.matcher(d).find()) || (t != null && LOC.matcher(t).find()) || (id != null && ID_LOC.matcher(id).matches());
        if (m && !n.isEditable() && n.isVisibleToUser()) out.add(n);
        for (int i = 0; i < n.getChildCount(); i++) coletar(n.getChild(i), out, prof + 1);
    }

    private AccessibilityNodeInfo achar(AccessibilityNodeInfo n, Pattern p) { return achar(n, p, 0); }
    private AccessibilityNodeInfo achar(AccessibilityNodeInfo n, Pattern p, int prof) {
        if (n == null || prof > 40) return null;
        CharSequence d = n.getContentDescription(), t = n.getText();
        if (n.isVisibleToUser() && ((t != null && p.matcher(t.toString().trim()).find()) || (d != null && p.matcher(d.toString().trim()).find()))) return n;
        for (int i = 0; i < n.getChildCount(); i++) { AccessibilityNodeInfo r = achar(n.getChild(i), p, prof + 1); if (r != null) return r; }
        return null;
    }

    private static String rotulo(AccessibilityNodeInfo n) {
        CharSequence t = n.getText() != null ? n.getText() : n.getContentDescription();
        return t == null ? "?" : t.toString();
    }

    private void clicar(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo c = n;
        while (c != null && !c.isClickable()) c = c.getParent();
        if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return;
        Rect r = new Rect(); n.getBoundsInScreen(r);
        Path p = new Path(); p.moveTo(r.exactCenterX(), r.exactCenterY());
        dispatchGesture(new GestureDescription.Builder().addStroke(new GestureDescription.StrokeDescription(p, 0, 60)).build(), null, null);
    }

    private void tempoEsgotado(Job j) {
        if (job != j) return;
        job = null;
        StringBuilder sb = new StringBuilder();
        try { AccessibilityNodeInfo raiz = getRootInActiveWindow(); sb.append("tela: ").append(raiz == null ? "?" : raiz.getPackageName()).append(" | "); despejar(raiz, sb, 0); } catch (Exception ignored) {}
        String arvore = sb.length() > 2500 ? sb.substring(0, 2500) + "…" : sb.toString();
        log(this, "NÃO concluiu (etapa " + j.etapa + "): " + j.passos + "\n" + arvore);
        try { AvisoNotif.alerta(this, new org.json.JSONObject(j.cli), j.chave); } catch (Exception ignored) {}
        try { startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)); } catch (Exception ignored) {}
    }

    private void despejar(AccessibilityNodeInfo n, StringBuilder sb, int prof) {
        if (n == null || prof > 30 || sb.length() > 2600) return;
        CharSequence d = n.getContentDescription(), t = n.getText();
        String id = n.getViewIdResourceName();
        if (d != null || t != null || id != null) {
            sb.append('[');
            if (id != null) sb.append(id.replace("com.whatsapp:id/", "#"));
            if (t != null) sb.append(" \"").append(t.length() > 40 ? t.subSequence(0, 40) : t).append('"');
            if (d != null) sb.append(" (").append(d.length() > 40 ? d.subSequence(0, 40) : d).append(')');
            if (n.isClickable()) sb.append(" *");
            sb.append("] ");
        }
        for (int i = 0; i < n.getChildCount(); i++) despejar(n.getChild(i), sb, prof + 1);
    }

    static void log(Context c, String s) {
        SharedPreferences sp = c.getSharedPreferences("percurso", MODE_PRIVATE);
        String hora = new SimpleDateFormat("dd/MM HH:mm:ss", Locale.getDefault()).format(new Date());
        String novo = hora + " " + s + "\n\n" + sp.getString("robo_log", "");
        if (novo.length() > 8000) novo = novo.substring(0, 8000);
        sp.edit().putString("robo_log", novo).apply();
    }
}
