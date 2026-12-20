// Native Android (Capacitor) bridge: FCM push registration and tap routing.
// In a regular browser window.Capacitor is absent and this file does nothing.
(async () => {
  const cap = window.Capacitor;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return;
  const { PushNotifications, App } = cap.Plugins || {};
  if (App && App.addListener) {
    App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack) window.history.back();
    });
  }
  if (!PushNotifications) return;
  try {
    let permission = await PushNotifications.checkPermissions();
    if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') {
      permission = await PushNotifications.requestPermissions();
    }
    if (permission.receive !== 'granted') return;
    await PushNotifications.createChannel({
      id: 'messages', name: 'Messages', importance: 5, visibility: 1, vibration: true
    }).catch(() => {});
    PushNotifications.addListener('registration', async ({ value }) => {
      try {
        await fetch('/api/v1/push/fcm-token', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) },
          body: JSON.stringify({ token: value })
        });
      } catch { /* retried on next launch */ }
    });
    PushNotifications.addListener('pushNotificationActionPerformed', (event) => {
      const thread = event.notification && event.notification.data && event.notification.data.thread_id;
      if (thread) window.location.hash = '#thread=' + encodeURIComponent(thread);
      window.location.reload();
    });
    await PushNotifications.register();
  } catch { /* push stays off; in-app realtime still works */ }
})();
