import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.avielco.agentpeerchat',
  appName: 'AgentPeerChat',
  webDir: 'www',
  server: {
    // The app loads the live site from Aviel's home PC over the tailnet,
    // so UI updates ship instantly without rebuilding the APK.
    url: 'http://desktop-ebsf6hv.taildfdfaa.ts.net:3000',
    cleartext: true,
    allowNavigation: ['desktop-ebsf6hv.taildfdfaa.ts.net', '100.109.2.81'],
  },
  android: {
    allowMixedContent: true,
  },
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
