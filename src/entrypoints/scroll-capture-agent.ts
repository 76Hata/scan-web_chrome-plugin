import { runScrollProbe } from '@/features/diagnostics/scrollProbe';
import { captureCommand, disconnectRegion } from '@/features/scrollCapture/agent';

export default defineUnlistedScript(() => {
  const scope = globalThis as typeof globalThis & {
    scanWebCaptureCommand?: typeof captureCommand;
    scanWebRunScrollProbe?: typeof runScrollProbe;
  };
  if (!scope.scanWebCaptureCommand) {
    scope.scanWebCaptureCommand = captureCommand;
    browser.runtime.onConnect.addListener((port) => {
      const token = /^scanweb-region:([0-9a-f]{32})$/.exec(port.name)?.[1];
      if (token) port.onDisconnect.addListener(() => disconnectRegion(token));
    });
  }
  if (import.meta.env.MODE === 'diagnostics') scope.scanWebRunScrollProbe ??= runScrollProbe;
});
