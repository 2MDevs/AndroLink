package com.hummm.percurso;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/** Recebe o push da loja e toca mesmo com o app fechado ou a tela apagada. */
public class Pedidos extends FirebaseMessagingService {
    static final String CANAL = "pedidos_loja_v1";

    @Override
    public void onNewToken(String t) {
        getSharedPreferences("percurso", MODE_PRIVATE).edit().putString("fcm", t).apply();
    }

    @Override
    public void onMessageReceived(RemoteMessage m) {
        Map<String, String> d = m.getData();
        String tipo = d.get("tipo");
        if (!"pedido".equals(tipo) && !"cancelado".equals(tipo)) return;
        mostrar(this, d);
        MainActivity.pedidoPush();
    }

    static void canal(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CANAL) != null) return;
        NotificationChannel ch = new NotificationChannel(CANAL, "Pedidos da loja", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Toca quando a loja manda um pedido para você");
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[]{0, 700, 300, 700, 300, 700});
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        ch.setSound(som(), new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        nm.createNotificationChannel(ch);
    }

    static Uri som() {
        Uri u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        if (u == null) u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        return u;
    }

    static void mostrar(Context c, Map<String, String> d) {
        canal(c);
        boolean cancelado = "cancelado".equals(d.get("tipo"));
        String loja = val(d.get("loja"), "Loja");
        String num = val(d.get("num"), "");
        String end = val(d.get("end"), "");
        Intent i = new Intent(c, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("pedidoPush", true);
        PendingIntent pi = PendingIntent.getActivity(c, 7, i,
                PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0));
        NotificationCompat.Builder b = new NotificationCompat.Builder(c, CANAL)
                .setSmallIcon(android.R.drawable.ic_dialog_map)
                .setContentTitle(cancelado ? "Pedido #" + num + " cancelado pela loja" : "🔔 Novo pedido · " + loja + (num.isEmpty() ? "" : " #" + num))
                .setContentText(cancelado ? "A loja tirou esse pedido de você." : end + " · toque para aceitar")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(cancelado ? "A loja tirou esse pedido de você." : end + "\nToque para abrir o Motool e aceitar."))
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .setSound(som())
                .setVibrate(new long[]{0, 700, 300, 700, 300, 700});
        Notification n = b.build();
        if (!cancelado) n.flags |= Notification.FLAG_INSISTENT; // toca até o motoboy abrir
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        nm.notify(("ped" + val(d.get("pedidoId"), num)).hashCode(), n);
    }

    static void limpar(Context c) {
        try { ((NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE)).cancelAll(); } catch (Exception e) { }
    }

    private static String val(String s, String p) { return s == null || s.isEmpty() ? p : s; }
}
