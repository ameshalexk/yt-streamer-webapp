// Standalone pure helper for ordinary-browser hands-free voice autostart.
// Fail-closed: authentication and ordinary-browser context are explicit caller
// inputs. detectOrdinaryBrowserHint is strictly a presentation/local-standby
// hint — never server authorization, never a parked grant. Never requests
// getUserMedia or sets parkedAcknowledged.

export const MIC_PERMISSION_STATES = Object.freeze([
  'granted',
  'prompt',
  'denied',
  'unknown',
]);

// Clear seam for a future owner-authenticated browser conversation path
// without private tools, using a server scope distinct from the parked ticket.
// Not implemented in this offline/local-wake standby slice.
export const ORDINARY_BROWSER_CONVERSATION_SEAM = Object.freeze({
  implemented: true,
  scope: 'browser_conversation',
  standbyLabel: 'Local Standby',
  requiresDistinctServerScope: true,
  privateToolsAllowed: false,
});

const TESLA_BROWSER_RE = /(?:Tesla\/|QtCarBrowser|\(X11;\s*GNU\/Linux\))/i;
const VEHICLE_BROWSER_RE = /(?:CarBrowser|Android Automotive|AAOS|CarPlay|InVehicle|Infotainment|Automotive|Polestar|Rivian|Lucid|MBUX|iDrive|WebOS\.Auto|FordSync|VolvoCars)/i;
const NON_ORDINARY_EMBEDDED_RE = /(?:SmartTV|Tizen|BRAVIA|CrKey|Web0S|HbbTV|PlayStation|Xbox|Nintendo)/i;
const ORDINARY_OS_RE = /(?:Macintosh|Mac OS X|Windows NT|X11;\s*Linux|Wayland;\s*Linux|CrOS|iPhone|iPad|iPod|Android)/i;
const ORDINARY_BROWSER_RE = /(?:Chrome\/|CriOS\/|Safari\/|Firefox\/|FxiOS\/|Edg\/|EdgA\/|EdgiOS\/)/i;

// Client-only presentation/local-standby hint. Never use as server
// authorization or to bypass parked requirements for private tools/actions.
export function detectOrdinaryBrowserHint({ navigatorObj = null, windowObj = null } = {}) {
  if (windowObj && windowObj.isSecureContext === false) {
    return Object.freeze({ isOrdinaryBrowser: false, classification: 'unknown' });
  }
  const ua = typeof navigatorObj?.userAgent === 'string' ? navigatorObj.userAgent.trim() : '';
  const uaDataPlatform = typeof navigatorObj?.userAgentData?.platform === 'string'
    ? navigatorObj.userAgentData.platform
    : '';
  const uaDataBrands = Array.isArray(navigatorObj?.userAgentData?.brands)
    ? navigatorObj.userAgentData.brands.map((entry) => String(entry?.brand || '')).join(' ')
    : '';
  const combined = `${ua} ${uaDataPlatform} ${uaDataBrands}`.trim();

  if (!ua) {
    return Object.freeze({ isOrdinaryBrowser: false, classification: 'unknown' });
  }
  if (TESLA_BROWSER_RE.test(combined)) {
    return Object.freeze({ isOrdinaryBrowser: false, classification: 'tesla' });
  }
  if (VEHICLE_BROWSER_RE.test(combined)) {
    return Object.freeze({ isOrdinaryBrowser: false, classification: 'vehicle' });
  }
  if (NON_ORDINARY_EMBEDDED_RE.test(combined)) {
    return Object.freeze({ isOrdinaryBrowser: false, classification: 'unknown' });
  }
  if (ORDINARY_OS_RE.test(ua) && ORDINARY_BROWSER_RE.test(ua)) {
    return Object.freeze({ isOrdinaryBrowser: true, classification: 'ordinary' });
  }
  return Object.freeze({ isOrdinaryBrowser: false, classification: 'unknown' });
}

export function normalizeMicPermissionState(value) {
  if (value === 'granted' || value === 'prompt' || value === 'denied') {
    return value;
  }
  return 'unknown';
}

export async function queryRememberedMicPermission({ permissions = null } = {}) {
  if (typeof permissions?.query !== 'function') {
    return 'unknown';
  }
  try {
    const status = await permissions.query({ name: 'microphone' });
    return normalizeMicPermissionState(status?.state);
  } catch {
    return 'unknown';
  }
}

export function evaluateOrdinaryBrowserVoiceAutostart(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const micPermission = normalizeMicPermissionState(opts.micPermission);

  const deny = (reason) => Object.freeze({
    allow: false,
    reason,
    micPermission,
    mode: 'off',
    cloudAudioOnLoad: false,
    setsParkedAcknowledged: false,
  });

  if (opts.authenticated !== true) {
    return deny('auth_required');
  }
  if (opts.ordinaryBrowserContext !== true) {
    return deny('ordinary_context_required');
  }
  if (opts.tabVisible !== true) {
    return deny('tab_hidden');
  }
  if (opts.explicitOff !== false) {
    return deny('explicit_off');
  }
  if (opts.explicitStop !== false) {
    return deny('explicit_stop');
  }
  if (micPermission !== 'granted') {
    return deny(`mic_permission_${micPermission}`);
  }

  return Object.freeze({
    allow: true,
    reason: 'ready',
    micPermission: 'granted',
    mode: 'local_wake_standby',
    cloudAudioOnLoad: false,
    setsParkedAcknowledged: false,
  });
}

export async function resolveOrdinaryBrowserVoiceAutostart(input) {
  const opts = input && typeof input === 'object' ? input : {};

  // Short-circuit before querying permissions if any non-permission guard fails.
  const precheck = evaluateOrdinaryBrowserVoiceAutostart({
    authenticated: opts.authenticated,
    ordinaryBrowserContext: opts.ordinaryBrowserContext,
    tabVisible: opts.tabVisible,
    explicitOff: opts.explicitOff,
    explicitStop: opts.explicitStop,
    micPermission: 'granted',
  });
  if (!precheck.allow) {
    return Object.freeze({
      ...precheck,
      micPermission: 'unknown',
    });
  }

  const micPermission = await queryRememberedMicPermission({
    permissions: opts.permissions ?? null,
  });

  return evaluateOrdinaryBrowserVoiceAutostart({
    authenticated: opts.authenticated,
    ordinaryBrowserContext: opts.ordinaryBrowserContext,
    tabVisible: opts.tabVisible,
    explicitOff: opts.explicitOff,
    explicitStop: opts.explicitStop,
    micPermission,
  });
}
