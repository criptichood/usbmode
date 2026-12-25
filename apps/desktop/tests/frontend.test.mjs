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
import { formatBytes, formatRate, formatUptime } from '../src/format.ts';
import {
  createHistoryEntry,
  loadTransferHistory,
  saveTransferHistory,
} from '../src/transferHistory.ts';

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
