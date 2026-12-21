package com.hummm.percurso;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.os.Parcelable;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.Normalizer;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Lê notificações do WhatsApp e avisa quando um cliente do percurso manda a localização. */
public class AvisoNotif extends NotificationListenerService {
    static final String CANAL = "loc_cliente";
    static final Map<String, PendingIntent> CONVERSAS = new HashMap<>();
    private final Map<String, Long> vistos = new HashMap<>();
    private static final Pattern JID = Pattern.compile("(\\d{10,15})@s\\.whatsapp\\.net");
    private static final Pattern LOC = Pattern.compile("📍|localiza[cç][aã]o|location|ubicaci[oó]n", Pattern.CASE_INSENSITIVE);

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        try {
            String pkg = sbn.getPackageName();
            if (!"com.whatsapp".equals(pkg) && !"com.whatsapp.w4b".equals(pkg)) return;
            Notification n = sbn.getNotification();
            if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
            Bundle ex = n.extras;
            String titulo = str(ex.getCharSequence(Notification.EXTRA_TITLE));
            String texto = str(ex.getCharSequence(Notification.EXTRA_TEXT));
            Parcelable[] msgs = ex.getParcelableArray(Notification.EXTRA_MESSAGES);
            if (msgs != null && msgs.length > 0 && msgs[msgs.length - 1] instanceof Bundle) {
                Bundle ult = (Bundle) msgs[msgs.length - 1];
                CharSequence t = ult.getCharSequence("text");
                if (t != null) texto = t.toString();
            }
            if (!LOC.matcher(texto).find()) return;

            String digitos = "";
            String ids = sbn.getKey() + " " + sbn.getTag() + " " + (Build.VERSION.SDK_INT >= 26 ? n.getShortcutId() : "");
            Matcher m = JID.matcher(ids);
            if (m.find()) digitos = m.group(1);
            String digTitulo = titulo.replaceAll("\\D", "");
            if (digitos.isEmpty() && digTitulo.length() >= 10) digitos = digTitulo;

            JSONObject cli = achar(digitos, titulo);
            if (cli == null) return;

            String chave = cli.optString("pid") + ":" + cli.optInt("idx");
            Long ant = vistos.get(chave);
            if (ant != null && System.currentTimeMillis() - ant < 90_000) return;
            vistos.put(chave, System.currentTimeMillis());
            if (n.contentIntent != null) CONVERSAS.put(chave, n.contentIntent);

            cli.put("chave", chave);
            if (Robo.ativo()) {
                String tel = cli.optString("tel").replaceAll("\\D", "");
                MainActivity.roboAviso(cli);
                Robo.iniciar(this, cli.toString(), chave, n.contentIntent, tel);
                return;
            }
            if (MainActivity.emPrimeiroPlano(cli)) return;
            alerta(this, cli, chave);
        } catch (Exception ignored) {}
    }

    private JSONObject achar(String digitos, String titulo) throws Exception {
        SharedPreferences sp = getSharedPreferences("percurso", MODE_PRIVATE);
        JSONArray arr = new JSONArray(sp.getString("clientes", "[]"));
        String nt = norm(titulo);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject c = arr.getJSONObject(i);
            String tel = c.optString("tel").replaceAll("\\D", "");
            if (tel.length() >= 8 && digitos.length() >= 8 && tel.endsWith(digitos.substring(digitos.length() - 8))) return c;
        }
        for (int i = 0; i < arr.length(); i++) {
            JSONObject c = arr.getJSONObject(i);
            String nome = norm(c.optString("nome"));
            if (nome.length() >= 3 && (nt.equals(nome) || nt.startsWith(nome + " "))) return c;
        }
        return null;
    }

    static void alerta(Context ctx, JSONObject cli, String chave) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CANAL) == null) {
            NotificationChannel ch = new NotificationChannel(CANAL, "Localização do cliente", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Avisa quando um cliente do percurso manda a localização no WhatsApp");
            nm.createNotificationChannel(ch);
        }
        Intent it = new Intent(ctx, MainActivity.class)
                .setAction(MainActivity.ACAO_LOC)
                .putExtra("cli", cli.toString())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, chave.hashCode(), it,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String quem = cli.optString("nome");
        if (quem.isEmpty()) quem = "Cliente da entrega " + (cli.optInt("idx") + 1);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CANAL)
                .setSmallIcon(android.R.drawable.ic_dialog_map)
                .setContentTitle("📍 " + quem + " mandou a localização")
                .setContentText(cli.optString("rua") + " · toque para abrir a conversa")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(pi);
        try { nm.notify(chave.hashCode(), b.build()); } catch (SecurityException ignored) {}
    }

    private static String str(CharSequence c) { return c == null ? "" : c.toString(); }
    private static String norm(String s) {
        String t = Normalizer.normalize(s == null ? "" : s, Normalizer.Form.NFD).replaceAll("\\p{M}", "");
        return t.toLowerCase().replaceAll("[^a-z0-9 ]", " ").replaceAll("\\s+", " ").trim();
    }
}
