/**
 * Translates raw daemon/adb/OS error strings into a user-facing explanation,
 * suggested next steps, and a copyable technical payload. Pure module so it is
 * shared by the UI alert, the error boundary, and unit tests.
 */

export type ErrorRecovery = 'restart-daemon' | 'retry' | null;

export interface ErrorPresentation {
  title: string;
  summary: string;
  steps: string[];
  technical: string;
  recovery: ErrorRecovery;
}

type Rule = {
  test: (raw: string, lower: string) => boolean;
  build: () => Omit<ErrorPresentation, 'technical'>;
};

type CodePresentation = (raw: string) => Omit<ErrorPresentation, 'technical'>;

// Stable daemon API error codes take precedence over text heuristics. Text matching
// remains as a fallback for older daemons, Rust/Tauri errors, and network failures.
const CODE_PRESENTATIONS: Record<string, CodePresentation> = {
  AGENT_PUSH_FAILED: () => ({
    title: "Couldn't copy the helper to your phone",
    summary:
      "USBMode couldn't install its small helper program onto the phone because of a local file permission problem. Your phone and ADB are fine.",
    steps: [
      'Restart the background service below, then click Connect again.',
      'If it still fails, unplug and replug the USB cable and retry.',
    ],
    recovery: 'restart-daemon',
  }),
  USB_UNAUTHORIZED: () => ({
    title: 'Approve USB debugging on your phone',
    summary:
      "Your phone hasn't authorized this computer yet, so it can't be used for USB tethering.",
    steps: [
      'Unlock your phone and look for the "Allow USB debugging?" prompt.',
      'Tick "Always allow from this computer" and tap Allow.',
      'If no prompt appears, unplug and replug the USB cable, then click Connect again.',
    ],
    recovery: 'retry',
  }),
  NO_DEVICE: () => ({
    title: 'No Android phone detected',
    summary: 'USBMode could not find an authorized Android device connected over USB.',
    steps: [
      'Use a data-capable USB cable (not a charge-only cable).',
      'On the phone, enable Developer Options and USB Debugging.',
      'Unlock the phone, approve the USB debugging prompt, then click Scan.',
    ],
    recovery: 'retry',
  }),
  MULTIPLE_DEVICES: () => ({
    title: 'More than one phone is connected',
    summary: 'USBMode found several authorized devices and cannot guess which one to use.',
    steps: [
      'Select the phone you want in the USB Device list.',
      'If it still fails, unplug the other phone(s) and click Connect again.',
    ],
    recovery: 'retry',
  }),
  DEVICE_OFFLINE: () => ({
    title: 'Your phone is offline',
    summary: 'The phone is connected but Android is not responding to ADB right now.',
    steps: [
      'Unlock the phone and check for an authorization prompt.',
      'Unplug and replug the USB cable, then click Scan.',
    ],
    recovery: 'retry',
  }),
  DEVICE_NOT_FOUND: () => ({
    title: 'Phone is no longer connected',
    summary: 'The selected Android device disappeared before the connection could start.',
    steps: ['Reconnect the USB cable and click Scan.', 'Then click Connect again.'],
    recovery: 'retry',
  }),
  ABI_UNSUPPORTED: () => ({
    title: "Couldn't identify your phone",
    summary: 'USBMode could not read the CPU type of the connected Android device.',
    steps: [
      'Unlock the phone, unplug and replug the USB cable.',
      'Click Scan, then Connect again.',
    ],
    recovery: 'retry',
  }),
  ADB_UNAVAILABLE: () => ({
    title: 'ADB (Android platform tools) not found',
    summary: 'USBMode needs Android platform tools to talk to your phone over USB.',
    steps: [
      'Install Android platform tools (for example: brew install android-platform-tools).',
      'Make sure adb is on your PATH, then restart the background service.',
    ],
    recovery: 'restart-daemon',
  }),
  ADMIN_REQUIRED: () => ({
    title: 'Administrator permission required',
    summary:
      'This action needs elevated permissions to configure the virtual network adapter or its routes.',
    steps: [
      'Click Connect and approve the administrator prompt.',
      'Or switch to "Proxy Only (No Admin)" if you do not want to grant admin access.',
    ],
    recovery: 'retry',
  }),
  PERMISSION_DENIED: () => ({
    title: 'Permission denied',
    summary: "USBMode doesn't have permission to access that file or folder.",
    steps: [
      'On the phone, pick a different folder (for example, Download).',
      'On this computer, choose a folder your user account can write to.',
    ],
    recovery: null,
  }),
  FILE_NOT_FOUND: () => ({
    title: 'File or folder not found',
    summary: 'The selected file or folder is no longer in that location on the phone.',
    steps: ['Refresh the file list and try again.'],
    recovery: 'retry',
  }),
  STORAGE_FULL: () => ({
    title: 'Not enough storage space',
    summary: 'There is not enough free space to finish this transfer.',
    steps: ['Free up some space on the phone (or this computer) and try again.'],
    recovery: 'retry',
  }),
  READ_ONLY: () => ({
    title: 'That location is read-only',
    summary: 'Android does not allow writing to this folder.',
    steps: ['Choose a folder inside Phone Memory or the SD card, such as Download.'],
    recovery: null,
  }),
  TIMEOUT: () => ({
    title: 'The request timed out',
    summary: 'The phone or background service took too long to respond.',
    steps: [
      'Make sure the phone is unlocked and the USB cable is connected.',
      'Click Connect (or retry the action) again.',
    ],
    recovery: 'retry',
  }),
  DAEMON_UNAUTHORIZED: () => ({
    title: 'The background service rejected the request',
    summary: 'The desktop app and the local background service are out of sync.',
    steps: ['Restart the background service below, then try again.'],
    recovery: 'restart-daemon',
  }),
  DAEMON_SHUTTING_DOWN: () => ({
    title: 'The background service is shutting down',
    summary: 'USBMode stopped its local background service before the request finished.',
    steps: ['Restart the background service below, then try again.'],
    recovery: 'restart-daemon',
  }),
  TUNNEL_ALREADY_ACTIVE: () => ({
    title: 'A connection is already in progress',
    summary: 'USBMode is already connecting or connected to a phone.',
    steps: ['Wait for the current attempt to finish, or disconnect first and try again.'],
    recovery: null,
  }),
  DEVICE_DISCONNECTED: () => ({
    title: 'Phone connection was lost',
    summary: 'The USB link to your phone dropped or the on-device helper stopped running.',
    steps: [
      'Check the USB cable is firmly connected and the phone is unlocked.',
      'If auto-reconnect is on, USBMode retries automatically. Otherwise click Connect again.',
    ],
    recovery: 'retry',
  }),
  INVALID_REQUEST: () => ({
    title: 'Invalid request',
    summary: 'USBMode could not complete that action because the request was not valid.',
    steps: ['Check the selected folder and options, then try again.'],
    recovery: null,
  }),
  DAEMON_FORBIDDEN: () => ({
    title: 'Request blocked for security',
    summary: 'The background service rejected a request from an untrusted origin or host.',
    steps: ['Restart USBMode and try again.'],
    recovery: 'restart-daemon',
  }),
  BATCH_PARTIAL: (raw) => ({
    title: "Some items couldn't be transferred",
    summary: raw || 'Some items in this batch failed while the rest completed successfully.',
    steps: ['Review the failed items above and try them again.'],
    recovery: 'retry',
  }),
};

const RULES: Rule[] = [
  {
    test: (_raw, lower) =>
      lower.includes('usbmode-agent') || lower.includes('temp agent file'),
    build: () => ({
      title: "Couldn't copy the helper to your phone",
      summary:
        "USBMode couldn't install its small helper program onto the phone because of a local file permission problem. Your phone and ADB are fine.",
      steps: [
        'Restart the background service below, then click Connect again.',
        'If it still fails, unplug and replug the USB cable and retry.',
      ],
      recovery: 'restart-daemon',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('administrator authorization was cancelled') ||
      lower.includes('administrator authorization (uac) was cancelled') ||
      lower.includes('uac was cancelled') ||
      lower.includes('authorization was cancelled') ||
      lower.includes('administrator authorization'),
    build: () => ({
      title: 'Administrator approval was cancelled',
      summary:
        'Virtual NIC mode needs one-time admin approval to create the virtual network adapter. Nothing was changed on your system.',
      steps: [
        'Click Connect again and approve the system prompt.',
        'Or choose "Proxy Only (No Admin)" to connect without admin rights.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) => lower.includes('adb binary not found'),
    build: () => ({
      title: 'ADB (Android platform tools) not found',
      summary: 'USBMode needs Android platform tools to talk to your phone over USB.',
      steps: [
        'Install Android platform tools (for example: brew install android-platform-tools).',
        'Make sure adb is on your PATH, then restart the background service.',
      ],
      recovery: 'restart-daemon',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('privilege') ||
      lower.includes('run with `sudo') ||
      lower.includes('operation not permitted') ||
      lower.includes('must be run as root') ||
      lower.includes('requires root') ||
      lower.includes('insufficient permissions') ||
      lower.includes('wintun.dll not found'),
    build: () => ({
      title: 'Administrator permission required',
      summary:
        'This action needs elevated permissions to configure the virtual network adapter or its routes.',
      steps: [
        'Click Connect and approve the administrator prompt.',
        'Or switch to "Proxy Only (No Admin)" if you do not want to grant admin access.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      (lower.includes('47192') ||
        lower.includes('occupied') ||
        lower.includes('daemon') ||
        lower.includes('port is busy') ||
        lower.includes('failed to start')) &&
      !lower.includes('unauthorized'),
    build: () => ({
      title: "The background service isn't responding",
      summary:
        'USBMode could not reach its local background service, or an older copy is still holding its port.',
      steps: [
        'Restart the background service below.',
        'If it still fails, close any other USBMode window and try again.',
      ],
      recovery: 'restart-daemon',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('failed to fetch') ||
      lower.includes('networkerror') ||
      lower.includes('load failed') ||
      lower.includes('econnrefused') ||
      lower.includes('connection refused') ||
      lower.includes('unable to reach usbmode-daemon') ||
      lower.includes('daemon status error'),
    build: () => ({
      title: "Can't reach the background service",
      summary: 'The USBMode desktop app lost contact with its local background service.',
      steps: [
        'Restart the background service below.',
        'If the window stays offline, quit and reopen USBMode.',
      ],
      recovery: 'restart-daemon',
    }),
  },
  {
    test: (_raw, lower) => lower === 'unauthorized' || (lower.includes('unauthorized') && !lower.includes('adb') && !lower.includes('device')),
    build: () => ({
      title: 'The background service rejected the request',
      summary: 'The desktop app and the local background service are out of sync.',
      steps: ['Restart the background service below, then try again.'],
      recovery: 'restart-daemon',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('device unauthorized') ||
      lower.includes('allow usb debugging') ||
      lower.includes('check rsa prompt') ||
      lower.includes('authorize this computer') ||
      lower.includes('usb debugging prompt') ||
      (lower.includes('adb') && lower.includes('unauthorized')),
    build: () => ({
      title: 'Approve USB debugging on your phone',
      summary:
        "Your phone hasn't authorized this computer yet, so it can't be used for USB tethering.",
      steps: [
        'Unlock your phone and look for the "Allow USB debugging?" prompt.',
        'Tick "Always allow from this computer" and tap Allow.',
        'If no prompt appears, unplug and replug the USB cable, then click Connect again.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('no android usb devices') ||
      lower.includes('no authorized android usb device') ||
      lower.includes('no devices') ||
      lower.includes('no usb device'),
    build: () => ({
      title: 'No Android phone detected',
      summary: 'USBMode could not find an authorized Android device connected over USB.',
      steps: [
        'Use a data-capable USB cable (not a charge-only cable).',
        'On the phone, enable Developer Options and USB Debugging.',
        'Unlock the phone, approve the USB debugging prompt, then click Scan.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) => lower.includes('multiple devices connected'),
    build: () => ({
      title: 'More than one phone is connected',
      summary: 'USBMode found several authorized devices and cannot guess which one to use.',
      steps: [
        'Select the phone you want in the USB Device list.',
        "If it still fails, unplug the other phone(s) and click Connect again.",
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('device offline') ||
      lower.includes('is offline') ||
      /\bstate\s+"offline"/.test(lower),
    build: () => ({
      title: 'Your phone is offline',
      summary: 'The phone is connected but Android is not responding to ADB right now.',
      steps: [
        'Unlock the phone and check for an authorization prompt.',
        'Unplug and replug the USB cable, then click Scan.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('not found') &&
      (lower.includes('device "') || lower.includes('device %q') || lower.includes('device not found')),
    build: () => ({
      title: 'Phone is no longer connected',
      summary: 'The selected Android device disappeared before the connection could start.',
      steps: ['Reconnect the USB cable and click Scan.', 'Then click Connect again.'],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) => lower.includes('could not detect cpu abi'),
    build: () => ({
      title: "Couldn't identify your phone",
      summary: 'USBMode could not read the CPU type of the connected Android device.',
      steps: [
        'Unlock the phone, unplug and replug the USB cable.',
        'Click Scan, then Connect again.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('already active') || lower.includes('already connecting'),
    build: () => ({
      title: 'A connection is already in progress',
      summary: 'USBMode is already connecting or connected to a phone.',
      steps: ['Wait for the current attempt to finish, or disconnect first and try again.'],
      recovery: null,
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('device disconnected') ||
      lower.includes('agent stopped') ||
      lower.includes('agent exited') ||
      lower.includes('closed unexpectedly') ||
      lower.includes('connection lost'),
    build: () => ({
      title: 'Phone connection was lost',
      summary: 'The USB link to your phone dropped or the on-device helper stopped running.',
      steps: [
        'Check the USB cable is firmly connected and the phone is unlocked.',
        'If auto-reconnect is on, USBMode retries automatically. Otherwise click Connect again.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('no such file or directory') ||
      lower.includes('file not found') ||
      lower.includes('does not exist'),
    build: () => ({
      title: 'File or folder not found',
      summary: 'The selected file or folder is no longer in that location on the phone.',
      steps: ['Refresh the file list and try again.'],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('no space left') ||
      lower.includes('storage full') ||
      lower.includes('insufficient storage'),
    build: () => ({
      title: 'Not enough storage space',
      summary: 'There is not enough free space to finish this transfer.',
      steps: ['Free up some space on the phone (or this computer) and try again.'],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) => lower.includes('read-only file system'),
    build: () => ({
      title: 'That location is read-only',
      summary: 'Android does not allow writing to this folder.',
      steps: ['Choose a folder inside Phone Memory or the SD card, such as Download.'],
      recovery: null,
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('permission denied') || lower.includes('operation not permitted'),
    build: () => ({
      title: 'Permission denied',
      summary: "USBMode doesn't have permission to access that file or folder.",
      steps: [
        'On the phone, pick a different folder (for example, Download).',
        'On this computer, choose a folder your user account can write to.',
      ],
      recovery: null,
    }),
  },
  {
    test: (_raw, lower) => lower.includes('cannot pull an entire storage root'),
    build: () => ({
      title: 'Select a specific file or folder',
      summary: 'USBMode cannot download the entire storage root in one step.',
      steps: ['Open Phone Memory or the SD card and select the files or folders you want.'],
      recovery: null,
    }),
  },
  {
    test: (_raw, lower) => lower.includes('timed out') || lower.includes('timeout') || lower.includes('deadline exceeded'),
    build: () => ({
      title: 'The request timed out',
      summary: 'The phone or background service took too long to respond.',
      steps: [
        'Make sure the phone is unlocked and the USB cable is connected.',
        'Click Connect (or retry the action) again.',
      ],
      recovery: 'retry',
    }),
  },
  {
    test: (_raw, lower) =>
      lower.includes('invalid mode') ||
      lower.includes('invalid listen') ||
      lower.includes('invalid mtu') ||
      lower.includes('invalid tun') ||
      lower.includes('invalid json'),
    build: () => ({
      title: 'Invalid connection settings',
      summary: 'USBMode rejected the requested settings before connecting.',
      steps: ['Restart the background service and try again.'],
      recovery: 'restart-daemon',
    }),
  },
];

function looksTechnical(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('exit status') ||
    lower.includes('adb:') ||
    lower.startsWith('adb ') ||
    lower.includes('errno') ||
    lower.includes('/var/folders/') ||
    lower.includes('/private/') ||
    lower.includes('0 files pushed') ||
    text.length > 140
  );
}

function firstLine(raw: string): string {
  const line = raw.trim().split(/\r?\n/)[0] ?? '';
  const compact = line.replace(/\s+/g, ' ').trim();
  return compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
}

export function describeError(
  raw: string | null | undefined,
  code?: string | null
): ErrorPresentation {
  const technical = (raw ?? '').trim();
  const lower = technical.toLowerCase();
  const technicalOrPlaceholder = technical || 'No technical details were recorded.';

  const normalizedCode = (code ?? '').trim().toUpperCase();
  if (normalizedCode) {
    const byCode = CODE_PRESENTATIONS[normalizedCode];
    if (byCode) {
      return { ...byCode(technical), technical: technicalOrPlaceholder };
    }
  }

  for (const rule of RULES) {
    if (rule.test(technical, lower)) {
      return { ...rule.build(), technical: technicalOrPlaceholder };
    }
  }

  const line = firstLine(technical);
  const summary =
    line && !looksTechnical(line)
      ? line
      : 'Something unexpected went wrong. The full message is available under technical details.';

  return {
    title: 'Something went wrong',
    summary,
    steps: [
      'Make sure the phone is unlocked and the USB cable is connected, then try again.',
      'Open Diagnostics for the full error log if the problem keeps happening.',
    ],
    technical: technicalOrPlaceholder,
    recovery: 'retry',
  };
}
