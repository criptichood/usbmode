import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_CATEGORY_RULES,
  DEFAULT_DOWNLOAD_SETTINGS,
  getFileExtension,
  joinLocalPath,
  loadDownloadSettings,
  resolveDestinationDir,
  sanitizeSubfolderName,
  saveDownloadSettings,
} from '../src/downloadSettings.ts';
import { describeError } from '../src/errorPresentation.ts';
import {
  aggregateUsageByDevice,
  allUsageSessions,
  buildUsageBuckets,
  buildUsageRange,
  filterUsageSessions,
  formatUsageDuration,
  parseDateInput,
  summarizeUsage,
} from '../src/usage.ts';
import { formatBytes, formatRate, formatUptime } from '../src/format.ts';
import {
  createHistoryEntry,
  loadTransferHistory,
  saveTransferHistory,
} from '../src/transferHistory.ts';
import {
  extractH264CodecString,
  mapCanvasPointerToDevice,
  parseMirrorWSFrame,
} from '../src/mirrorCodec.ts';
import {
  clampMirrorPan,
  computeFitSize,
  oneToOneMirrorZoom,
  zoomMirrorAtPoint,
} from '../src/mirrorView.ts';

function installMockLocalStorage() {
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, String(v));
      },
      removeItem: (k) => {
        store.delete(k);
      },
      clear: () => store.clear(),
    },
  });
  return store;
}

describe('friendly error presentation', () => {
  it('translates the elevated adb push permission error into a friendly explanation', () => {
    const raw =
      "adb push agent: adb push /var/folders/vn/vvx2f4fx3qjg1h5wh2gnv2dh0000gn/T/usbmode-agent-3578002275 /data/local/tmp/usbmode-agent: exit status 1 (adb: error: opening '/var/folders/vn/vvx2f4fx3qjg1h5wh2gnv2dh0000gn/T/usbmode-agent-3578002275' locally failed: Permission denied ... 0 files pushed, 0 skipped.)";
    const p = describeError(raw);
    assert.equal(p.title, "Couldn't copy the helper to your phone");
    assert.ok(p.steps.length > 0);
    assert.equal(p.recovery, 'restart-daemon');
    assert.equal(p.technical, raw);
  });

  it('distinguishes daemon token unauthorized from phone USB-debugging unauthorized', () => {
    assert.equal(describeError('unauthorized').recovery, 'restart-daemon');
    const phone = describeError(
      'adb shell getprop ro.product.cpu.abi: exit status 1 (error: device unauthorized. Allow USB debugging)'
    );
    assert.equal(phone.title, 'Approve USB debugging on your phone');
    assert.equal(phone.recovery, 'retry');
  });

  it('maps common connection, daemon, and file failures', () => {
    assert.equal(describeError('Administrator authorization was cancelled.').title, 'Administrator approval was cancelled');
    assert.equal(
      describeError('Port 127.0.0.1:47192 is occupied by an older elevated USBMode daemon.').recovery,
      'restart-daemon'
    );
    assert.equal(
      describeError('no Android USB devices detected (enable USB Debugging and reconnect cable)').title,
      'No Android phone detected'
    );
    const perm = describeError('adb push report.pdf: Permission denied');
    assert.equal(perm.title, 'Permission denied');
    assert.ok(perm.steps.length > 0);
  });

  it('keeps raw technical noise out of the default summary', () => {
    const raw = 'adb: error: something odd happened: exit status 1 at /var/folders/x/y';
    const p = describeError(raw);
    assert.equal(p.title, 'Something went wrong');
    assert.ok(!p.summary.includes('exit status'));
    assert.equal(p.technical, raw);

    const human = describeError('The phone rejected the request');
    assert.equal(human.summary, 'The phone rejected the request');
  });

  it('prefers structured daemon error codes over text heuristics', () => {
    const byCode = describeError('opaque backend failure', 'NO_DEVICE');
    assert.equal(byCode.title, 'No Android phone detected');
    assert.equal(byCode.recovery, 'retry');
    assert.equal(byCode.technical, 'opaque backend failure');

    const partial = describeError('Downloaded 2 of 3 items. 1 failed: a.pdf: Permission denied', 'BATCH_PARTIAL');
    assert.equal(partial.title, "Some items couldn't be transferred");
    assert.ok(partial.summary.includes('2 of 3'));

    const unknownCode = describeError('adb push /tmp/usbmode-agent-1: Permission denied', 'SOMETHING_NEW');
    assert.equal(unknownCode.title, "Couldn't copy the helper to your phone");
  });
});

describe('data usage aggregation', () => {
  const day = 86_400_000;
  const phone = {
    id: 'a',
    device_serial: 'SER1',
    device_model: 'Pixel 8',
    mode: 'tun',
    started_at: new Date(2026, 0, 15, 10, 0, 0).getTime(),
    ended_at: new Date(2026, 0, 15, 10, 5, 0).getTime(),
    duration_sec: 300,
    rx_bytes: 1000,
    tx_bytes: 500,
  };
  const laptop = {
    id: 'b',
    device_serial: 'SER2',
    device_model: 'Galaxy S24',
    mode: 'proxy',
    started_at: new Date(2025, 10, 1, 9, 0, 0).getTime(),
    ended_at: new Date(2025, 10, 1, 9, 30, 0).getTime(),
    duration_sec: 1800,
    rx_bytes: 4000,
    tx_bytes: 2000,
  };
  const active = {
    id: 'c',
    device_serial: 'SER1',
    device_model: 'Pixel 8',
    mode: 'tun',
    started_at: new Date(2026, 0, 16, 12, 0, 0).getTime(),
    ended_at: new Date(2026, 0, 16, 12, 10, 0).getTime(),
    duration_sec: 600,
    rx_bytes: 300,
    tx_bytes: 700,
    active: true,
  };

  it('filters by range, includes the active session, and aggregates devices', () => {
    const sessions = allUsageSessions({ sessions: [phone, laptop], active });
    assert.equal(sessions.length, 3);

    const now = new Date(2026, 0, 16, 13, 0, 0);
    const all = buildUsageRange('all', now);
    assert.equal(filterUsageSessions(sessions, all.startMs, all.endMs).length, 3);

    const week = buildUsageRange('week', now);
    const weekSessions = filterUsageSessions(sessions, week.startMs, week.endMs);
    assert.equal(weekSessions.length, 2);

    const today = buildUsageRange('today', now);
    const todaySessions = filterUsageSessions(sessions, today.startMs, today.endMs);
    assert.equal(todaySessions.length, 1);
    assert.equal(todaySessions[0].id, 'c');

    const summary = summarizeUsage(weekSessions);
    assert.equal(summary.rx, 1300);
    assert.equal(summary.tx, 1200);
    assert.equal(summary.total, 2500);
    assert.equal(summary.sessions, 2);
    assert.equal(summary.durationSec, 900);

    const byDeviceAll = aggregateUsageByDevice(sessions);
    assert.equal(byDeviceAll.length, 2);
    assert.equal(byDeviceAll[0].serial, 'SER2');
    assert.equal(byDeviceAll[0].total, 6000);
    assert.equal(byDeviceAll[1].serial, 'SER1');
    assert.equal(byDeviceAll[1].total, 2500);
    assert.equal(byDeviceAll[1].sessions, 2);
  });

  it('builds hourly, daily, and monthly buckets for custom ranges', () => {
    const now = new Date(2026, 0, 16, 13, 0, 0);
    const sessions = allUsageSessions({ sessions: [phone, laptop] });

    const todayBuckets = buildUsageBuckets(
      filterUsageSessions(sessions, new Date(2026, 0, 15, 0, 0, 0).getTime(), now.getTime()),
      buildUsageRange('today', new Date(2026, 0, 15, 23, 0, 0)),
      new Date(2026, 0, 15, 23, 0, 0)
    );
    assert.equal(todayBuckets.length, 24);
    assert.equal(todayBuckets[10].rx, 1000);
    assert.equal(todayBuckets[10].tx, 500);

    const weekBuckets = buildUsageBuckets(
      filterUsageSessions(sessions, now.getTime() - 6 * day, now.getTime()),
      buildUsageRange('week', now),
      now
    );
    assert.equal(weekBuckets.length, 7);
    const weekTotal = weekBuckets.reduce((sum, b) => sum + b.rx + b.tx, 0);
    assert.equal(weekTotal, 1500);

    const customStart = '2025-10-01';
    const customEnd = '2026-01-16';
    const customRange = buildUsageRange('custom', now, customStart, customEnd);
    assert.ok(customRange.startMs !== null && customRange.endMs !== null);
    const customBuckets = buildUsageBuckets(
      filterUsageSessions(sessions, customRange.startMs, customRange.endMs),
      customRange,
      now
    );
    // > 60 days should roll up to calendar months.
    assert.ok(customBuckets.length <= 5);
    const monthTotals = customBuckets.reduce((sum, b) => sum + b.rx + b.tx, 0);
    assert.equal(monthTotals, 7500);
  });

  it('parses custom date inputs and formats durations', () => {
    const start = parseDateInput('2026-01-15');
    const end = parseDateInput('2026-01-15', true);
    assert.ok(start !== null && end !== null);
    assert.equal(new Date(start).getHours(), 0);
    assert.equal(new Date(end).getHours(), 23);
    assert.equal(parseDateInput('not-a-date'), null);
    assert.equal(formatUsageDuration(0), '0s');
    assert.equal(formatUsageDuration(65), '1m 5s');
    assert.equal(formatUsageDuration(3720), '1h 2m');
  });
});

describe('format helpers', () => {
  it('formats bytes, rates, and uptime cleanly', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatRate(2048), '2.0 KB/s');
    assert.equal(formatUptime(65), '01:05');
    assert.equal(formatUptime(3661), '01:01:01');
  });
});

describe('downloadSettings & path sanitization', () => {
  it('extracts lowercase file extensions safely', () => {
    assert.equal(getFileExtension('report.PDF'), 'pdf');
    assert.equal(getFileExtension('.hidden'), '');
    assert.equal(getFileExtension('noext'), '');
  });

  it('sanitizes subfolder names against traversal (SEC-14)', () => {
    assert.equal(sanitizeSubfolderName('../../etc'), 'etc');
    assert.equal(sanitizeSubfolderName('Docs/Sub\\Dir'), 'DocsSubDir');
    assert.equal(joinLocalPath('/Users/alice/Downloads', '../Documents'), '/Users/alice/Downloads/Documents');
    assert.equal(joinLocalPath('C:\\Users\\alice\\Downloads', 'Music'), 'C:\\Users\\alice\\Downloads\\Music');
  });

  it('resolves category destination directories and falls back to base dir for unmatched files', () => {
    const settings = { ...DEFAULT_DOWNLOAD_SETTINGS, organizeByType: true };
    assert.equal(
      resolveDestinationDir('book.pdf', false, '/Users/alice/Downloads', settings),
      '/Users/alice/Downloads/Documents'
    );
    assert.equal(
      resolveDestinationDir('unknown.xyz', false, '/Users/alice/Downloads', settings),
      '/Users/alice/Downloads'
    );
    assert.equal(
      resolveDestinationDir('DCIM', true, '/Users/alice/Downloads', settings),
      '/Users/alice/Downloads'
    );
  });

  it('validates corrupted localStorage and preserves intentionally empty rules', () => {
    const store = installMockLocalStorage();
    saveDownloadSettings({
      saveMode: 'auto',
      designatedFolder: '/Users/alice/Downloads',
      organizeByType: true,
      rules: [],
    });
    const loadedEmpty = loadDownloadSettings();
    assert.equal(loadedEmpty.saveMode, 'auto');
    assert.deepEqual(loadedEmpty.rules, []);

    store.set(
      'usbmode.downloadSettings.v1',
      JSON.stringify({
        saveMode: 'invalid',
        rules: [{ id: 'ok', folder: '../Docs', extensions: ['.PDF', 'txt'] }, { bad: true }],
      })
    );
    const loaded = loadDownloadSettings();
    assert.equal(loaded.saveMode, 'ask');
    assert.equal(loaded.rules.length, 1);
    assert.equal(loaded.rules[0].folder, 'Docs');
    assert.deepEqual(loaded.rules[0].extensions, ['pdf', 'txt']);
    assert.ok(DEFAULT_CATEGORY_RULES.length >= 5);
  });
});

describe('transferHistory persistence & validation', () => {
  it('saves, loads, and filters malformed entries safely', () => {
    const store = installMockLocalStorage();
    const entry = createHistoryEntry({
      direction: 'download',
      name: 'invoice.pdf',
      fromPath: '/storage/emulated/0/Download/invoice.pdf',
      toPath: '/Users/alice/Downloads/invoice.pdf',
      sizeBytes: 4096,
      bytesPerSec: 102400,
    });
    saveTransferHistory([entry]);
    const loaded = loadTransferHistory();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, 'invoice.pdf');

    store.set(
      'usbmode.transferHistory.v1',
      JSON.stringify([entry, { id: 'bad', direction: 'hacked' }, null])
    );
    const filtered = loadTransferHistory();
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, entry.id);
  });
});

describe('mirrorApi binary framing & coordinate mapping', () => {
  it('parses session, config, and keyframe binary WS frames', () => {
    const sess = new ArrayBuffer(9);
    const sv = new DataView(sess);
    sv.setUint8(0, 1);
    sv.setUint32(1, 1080, false);
    sv.setUint32(5, 2400, false);
    const p1 = parseMirrorWSFrame(sess);
    assert.deepEqual(p1, { kind: 1, width: 1080, height: 2400 });

    const kf = new ArrayBuffer(12);
    const kv = new DataView(kf);
    kv.setUint8(0, 3);
    kv.setUint32(1, 0, false);
    kv.setUint32(5, 42000, false);
    kv.setUint8(9, 0xaa);
    kv.setUint8(10, 0xbb);
    kv.setUint8(11, 0xcc);
    const p3 = parseMirrorWSFrame(kf);
    assert.equal(p3?.kind, 3);
    assert.equal(p3?.ptsUs, 42000);
    assert.deepEqual(Array.from(p3?.data ?? []), [0xaa, 0xbb, 0xcc]);

    const audio = new ArrayBuffer(5);
    const av = new DataView(audio);
    av.setUint8(0, 5);
    av.setUint8(1, 0x10);
    av.setUint8(2, 0x20);
    av.setUint8(3, 0x30);
    av.setUint8(4, 0x40);
    const p5 = parseMirrorWSFrame(audio);
    assert.equal(p5?.kind, 5);
    assert.deepEqual(Array.from(p5?.data ?? []), [0x10, 0x20, 0x30, 0x40]);

    const clip = new TextEncoder().encode('hi!');
    const clipBuf = new Uint8Array(1 + clip.length);
    clipBuf[0] = 6;
    clipBuf.set(clip, 1);
    const p6 = parseMirrorWSFrame(clipBuf.buffer);
    assert.equal(p6?.kind, 6);
    assert.equal(new TextDecoder().decode(p6?.data), 'hi!');
  });

  it('extracts avc1 codec string from Annex-B SPS NAL unit', () => {
    const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28, 0xac]);
    assert.equal(extractH264CodecString(sps), 'avc1.640028');
    assert.equal(extractH264CodecString(new Uint8Array([1, 2, 3])), 'avc1.42E029');
  });

  it('maps canvas pointer coordinates to clamped device pixels', () => {
    const rect = { left: 100, top: 50, width: 360, height: 800 };
    assert.deepEqual(mapCanvasPointerToDevice(280, 450, rect, 1080, 2400), { x: 540, y: 1200 });
    assert.deepEqual(mapCanvasPointerToDevice(0, 0, rect, 1080, 2400), { x: 0, y: 0 });
    assert.deepEqual(mapCanvasPointerToDevice(999, 9999, rect, 1080, 2400), { x: 1079, y: 2399 });
  });
});

describe('mirror view zoom/pan math', () => {
  it('fits a portrait phone into a viewport preserving aspect ratio', () => {
    assert.deepEqual(computeFitSize({ w: 360, h: 800 }, { w: 1080, h: 2400 }), { w: 360, h: 800 });
    assert.deepEqual(computeFitSize({ w: 1000, h: 700 }, { w: 1080, h: 2400 }), {
      w: 315,
      h: 700,
    });
    assert.deepEqual(computeFitSize({ w: 0, h: 700 }, { w: 1080, h: 2400 }), { w: 0, h: 0 });
  });

  it('clamps zoom and keeps the zoomed canvas from being panned off-screen', () => {
    const viewport = { w: 360, h: 800 };
    const source = { w: 1080, h: 2400 };
    const zoomed = zoomMirrorAtPoint({
      zoom: 1,
      pan: { x: 0, y: 0 },
      factor: 2,
      point: { x: 180, y: 400 },
      viewport,
      source,
    });
    assert.equal(zoomed.zoom, 2);
    assert.deepEqual(zoomed.pan, { x: 0, y: 0 });
    assert.deepEqual(clampMirrorPan({ x: 999, y: -999 }, { w: 720, h: 1600 }, viewport), {
      x: 180,
      y: -400,
    });
    const min = zoomMirrorAtPoint({
      zoom: 2,
      pan: { x: 100, y: 0 },
      factor: 0.1,
      point: { x: 10, y: 10 },
      viewport,
      source,
    });
    assert.equal(min.zoom, 1);
    assert.deepEqual(min.pan, { x: 0, y: 0 });
  });

  it('keeps the point under the cursor fixed while zooming and computes 1:1 zoom', () => {
    const viewport = { w: 360, h: 800 };
    const source = { w: 1080, h: 2400 };
    const before = zoomMirrorAtPoint({
      zoom: 1,
      pan: { x: 0, y: 0 },
      factor: 2,
      point: { x: 270, y: 400 },
      viewport,
      source,
    });
    // Right-of-center cursor: content under it stays at the same viewport point after zoom.
    const fit = computeFitSize(viewport, source);
    const canvasW = fit.w * before.zoom;
    const left = (viewport.w - canvasW) / 2 + before.pan.x;
    const nx = (270 - left) / canvasW;
    assert.ok(Math.abs(nx - 0.75) < 1e-9);
    // Native 1080px stream on a 2x Retina display needs 150% zoom over a 360px fit width.
    assert.equal(oneToOneMirrorZoom(viewport, source, 2), 1.5);
    assert.equal(oneToOneMirrorZoom(viewport, source, 1), 3);
  });
});

import {
  captureStamp,
  formatMediaDuration,
  joinLocalPath as joinCameraPath,
  loadCameraCaptureDirs,
  loadCameraGallery,
  photoFilename,
  saveCameraCaptureDir,
  saveCameraGallery,
  uniqueFilename,
  videoFilename,
} from '../src/cameraMedia.ts';

describe('phone camera media helpers', () => {
  it('builds timestamped photo and video filenames', () => {
    const date = new Date(2026, 11, 31, 9, 5, 7);
    assert.equal(captureStamp(date), '20261231_090507');
    assert.equal(photoFilename(date), 'IMG_20261231_090507.jpg');
    assert.equal(videoFilename(date), 'VID_20261231_090507.mp4');
  });

  it('avoids filename collisions in one second', () => {
    assert.equal(uniqueFilename('IMG_1.jpg', []), 'IMG_1.jpg');
    assert.equal(uniqueFilename('IMG_1.jpg', ['IMG_1.jpg']), 'IMG_1_1.jpg');
    assert.equal(
      uniqueFilename('IMG_1.jpg', ['IMG_1.jpg', 'IMG_1_1.jpg']),
      'IMG_1_2.jpg'
    );
  });

  it('joins POSIX and Windows capture folders', () => {
    assert.equal(joinCameraPath('/Users/me/Pictures/USBMode Camera', 'a.jpg'), '/Users/me/Pictures/USBMode Camera/a.jpg');
    assert.equal(joinCameraPath('C:\\Users\\me\\Pictures\\', 'a.mp4'), 'C:\\Users\\me\\Pictures\\a.mp4');
  });

  it('formats recording durations', () => {
    assert.equal(formatMediaDuration(0), '0:00');
    assert.equal(formatMediaDuration(65_000), '1:05');
    assert.equal(formatMediaDuration(3_665_000), '1:01:05');
  });

  it('persists separate photo and video folders independently', () => {
    installMockLocalStorage();
    saveCameraCaptureDir('photos', '/Users/me/Pictures/USBMode Camera');
    saveCameraCaptureDir('videos', '/Users/me/Movies/USBMode Camera');
    assert.deepEqual(loadCameraCaptureDirs(), {
      photos: '/Users/me/Pictures/USBMode Camera',
      videos: '/Users/me/Movies/USBMode Camera',
    });
    saveCameraCaptureDir('videos', '');
    assert.equal(loadCameraCaptureDirs().videos, '');
    assert.equal(loadCameraCaptureDirs().photos, '/Users/me/Pictures/USBMode Camera');
  });

  it('persists capture metadata without ephemeral blob URLs', () => {
    installMockLocalStorage();
    saveCameraGallery([
      {
        id: 'a',
        kind: 'photo',
        name: 'IMG.jpg',
        path: '/tmp/IMG.jpg',
        createdAt: 123,
        url: 'blob:ephemeral',
      },
    ]);
    const loaded = loadCameraGallery();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, 'IMG.jpg');
    assert.equal(loaded[0].url, undefined);
  });
});
