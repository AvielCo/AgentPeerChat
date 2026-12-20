// Native Android (Capacitor) bridge: FCM push registration and tap routing.
// In a regular browser window.Capacitor is absent and this file does nothing.
(async () => {
  const cap = window.Capacitor;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return;
  const { PushNotifications, App } = cap.Plugins || {};
  if (App && App.addListener) {
    let lastRootBackAt = 0;
    App.addListener('backButton', ({ canGoBack }) => {
      // The web app owns routing: back walks its route stack, closes
      // overlays first, and reports 'root' on the main Conversations
      // screen. There, a second press within 2s exits the app.
      const result = typeof window.__apcHandleBack === 'function' ? window.__apcHandleBack() : null;
      if (result === 'handled') return;
      if (result === 'root') {
        const now = Date.now();
        if (now - lastRootBackAt < 2000) { if (App.exitApp) App.exitApp(); return; }
        lastRootBackAt = now;
        if (typeof window.__apcToast === 'function') window.__apcToast('Press back again to exit');
        return;
      }
      if (canGoBack) window.history.back();
      else if (App.exitApp) App.exitApp();
    });
  }
  if (!PushNotifications) return;
  let fcmToken = null;
  let registered = false;
  async function postToken() {
    if (!fcmToken || registered) return;
    try {
      const response = await fetch('/api/v1/push/fcm-token', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) },
        body: JSON.stringify({ token: fcmToken })
      });
      if (response.ok) registered = true;
    } catch { /* retried below */ }
  }
  // The token POST needs a signed-in session, which may not exist yet on
  // first launch. Retry until it lands (covers the sign-in that follows).
  async function postTokenWithRetry() {
    for (let attempt = 0; attempt < 30 && !registered; attempt++) {
      await postToken();
      if (!registered) await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
  try {
    let permission = await PushNotifications.checkPermissions();
    if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') {
      permission = await PushNotifications.requestPermissions();
    }
    if (permission.receive !== 'granted') return;
    await PushNotifications.createChannel({
      id: 'messages', name: 'Messages', importance: 5, visibility: 1, vibration: true
    }).catch(() => {});
    PushNotifications.addListener('registration', ({ value }) => {
      fcmToken = value;
      void postTokenWithRetry();
    });
    PushNotifications.addListener('pushNotificationActionPerformed', (event) => {
      const thread = event.notification && event.notification.data && event.notification.data.thread_id;
      if (thread) window.location.hash = '#thread=' + encodeURIComponent(thread);
      window.location.reload();
    });
    await PushNotifications.register();
  } catch { /* push stays off; in-app realtime still works */ }
})();
