package adb

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultStorageRoot is Android's canonical internal shared storage path (Phone Memory).
	DefaultStorageRoot = "/storage/emulated/0"
)

// StorageVolume describes a mounted user storage volume (Phone Memory or external SD Card).
type StorageVolume struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	Path       string `json:"path"`
	Kind       string `json:"kind"` // "internal" or "sdcard"
	TotalBytes int64  `json:"total_bytes"`
	FreeBytes  int64  `json:"free_bytes"`
}

// FileEntry describes a file or directory on the connected Android device.
type FileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"is_dir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"mod_time"`
}

// TransferResult summarizes a completed USB push or pull transfer.
type TransferResult struct {
	Name        string  `json:"name"`
	RemotePath  string  `json:"remote_path"`
	LocalPath   string  `json:"local_path,omitempty"`
	SizeBytes   int64   `json:"size_bytes"`
	DurationMs  int64   `json:"duration_ms"`
	BytesPerSec float64 `json:"bytes_per_sec"`
}

var validExternalVolRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// SanitizeRemotePath normalizes and validates an Android path inside Phone Memory or mounted SD Card volumes.
func SanitizeRemotePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "/sdcard" || trimmed == "/sdcard/" {
		return DefaultStorageRoot, nil
	}
	if strings.ContainsRune(trimmed, '\x00') || strings.ContainsAny(trimmed, "\r\n") {
		return "", errors.New("invalid control character in remote path")
	}
	if strings.ContainsRune(trimmed, '\\') {
		return "", errors.New("backslash is not allowed in remote Android path")
	}

	var cleaned string
	if !strings.HasPrefix(trimmed, "/") {
		for _, seg := range strings.Split(trimmed, "/") {
			if seg == ".." {
				return "", fmt.Errorf("path traversal %q is not allowed", raw)
			}
		}
		cleaned = path.Clean(DefaultStorageRoot + "/" + trimmed)
		if cleaned != DefaultStorageRoot && !strings.HasPrefix(cleaned, DefaultStorageRoot+"/") {
			return "", fmt.Errorf("relative path %q escapes Phone Memory", raw)
		}
	} else {
		cleaned = path.Clean(trimmed)
	}

	// Normalize legacy /sdcard symlink alias to canonical Phone Memory path.
	if cleaned == "/sdcard" {
		cleaned = DefaultStorageRoot
	} else if strings.HasPrefix(cleaned, "/sdcard/") {
		cleaned = DefaultStorageRoot + strings.TrimPrefix(cleaned, "/sdcard")
	}

	if cleaned == DefaultStorageRoot || strings.HasPrefix(cleaned, DefaultStorageRoot+"/") {
		return cleaned, nil
	}

	// Allow real external SD card / OTG volumes mounted at /storage/<VOLUME_ID>[/...]
	if strings.HasPrefix(cleaned, "/storage/") {
		rest := strings.TrimPrefix(cleaned, "/storage/")
		vol := strings.SplitN(rest, "/", 2)[0]
		if vol != "" &&
			vol != "self" &&
			vol != "emulated" &&
			vol != "enc_emulated" &&
			vol != "knox-emulated" &&
			vol != "." &&
			vol != ".." &&
			validExternalVolRe.MatchString(vol) {
			return cleaned, nil
		}
	}

	return "", fmt.Errorf("path %q is outside Phone Memory or external SD card storage", raw)
}

func validateLocalFilename(name string) error {
	if name == "" || name == "." || name == ".." {
		return errors.New("invalid filename")
	}
	if strings.ContainsRune(name, '\x00') || strings.ContainsAny(name, "\r\n/\\") {
		return fmt.Errorf("invalid characters in filename %q", name)
	}
	upper := strings.ToUpper(strings.TrimSuffix(name, filepath.Ext(name)))
	switch upper {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return fmt.Errorf("reserved filename %q is not allowed", name)
	}
	return nil
}

func resolveNearestExisting(p string) (string, error) {
	cur := filepath.Clean(p)
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			rel, relErr := filepath.Rel(cur, p)
			if relErr != nil || rel == "." {
				return resolved, nil
			}
			return filepath.Join(resolved, rel), nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(p), nil
		}
		cur = parent
	}
}

// ValidateLocalHostPath verifies that a local host path is absolute, contains no
// control characters or UNC shares, and does not resolve into protected OS system directories.
func ValidateLocalHostPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("local path is empty")
	}
	if strings.ContainsRune(trimmed, '\x00') || strings.ContainsAny(trimmed, "\r\n") {
		return "", errors.New("invalid control character in local path")
	}
	if strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, `//`) {
		return "", errors.New("network UNC paths are not allowed")
	}
	cleaned := filepath.Clean(trimmed)
	if !filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("local path %q must be absolute", raw)
	}
	resolved, err := resolveNearestExisting(cleaned)
	if err != nil {
		return "", err
	}
	if isForbiddenSystemPath(resolved) || isForbiddenSystemPath(cleaned) {
		return "", fmt.Errorf("access to protected system path %q is forbidden", cleaned)
	}
	if err := validatePlatformLocalHostPath(trimmed, cleaned, resolved); err != nil {
		return "", err
	}
	return cleaned, nil
}

// shellSingleQuote safely wraps a string in POSIX single quotes for `adb shell`.
func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// DefaultDownloadsDir returns the invoking user's Downloads folder (safe under sudo).
func DefaultDownloadsDir() string {
	home := resolveRealUserHome()
	if home == "" {
		return os.TempDir()
	}
	return filepath.Join(home, "Downloads")
}

// ListStorages discovers Phone Memory (/storage/emulated/0) and any mounted external SD cards.
func (c *Client) ListStorages(ctx context.Context, serial string) ([]StorageVolume, error) {
	volumes := make([]StorageVolume, 0, 2)

	total, free := c.storageSpace(ctx, serial, DefaultStorageRoot)
	volumes = append(volumes, StorageVolume{
		ID:         "internal",
		Label:      "Phone Memory",
		Path:       DefaultStorageRoot,
		Kind:       "internal",
		TotalBytes: total,
		FreeBytes:  free,
	})

	out, err := c.runDevice(ctx, serial, "shell", "ls -1 /storage 2>/dev/null || true")
	if err == nil {
		scanner := bufio.NewScanner(strings.NewReader(out))
		sdCount := 0
		for scanner.Scan() {
			name := strings.TrimSpace(scanner.Text())
			if name == "" || name == "emulated" || name == "self" || name == "enc_emulated" || name == "knox-emulated" || strings.HasPrefix(name, ".") {
				continue
			}
			volPath := "/storage/" + name
			// Verify volume is actually accessible
			if _, checkErr := c.runDevice(ctx, serial, "shell", "[ -d "+shellSingleQuote(volPath)+" ] && [ -r "+shellSingleQuote(volPath)+" ]"); checkErr != nil {
				continue
			}
			sdCount++
			label := "SD Card"
			if sdCount > 1 {
				label = fmt.Sprintf("SD Card (%s)", name)
			}
			sdTotal, sdFree := c.storageSpace(ctx, serial, volPath)
			volumes = append(volumes, StorageVolume{
				ID:         name,
				Label:      label,
				Path:       volPath,
				Kind:       "sdcard",
				TotalBytes: sdTotal,
				FreeBytes:  sdFree,
			})
		}
	}

	return volumes, nil
}

func (c *Client) storageSpace(ctx context.Context, serial, dirPath string) (totalBytes, freeBytes int64) {
	out, err := c.runDevice(ctx, serial, "shell", "df -k "+shellSingleQuote(dirPath)+" 2>/dev/null | tail -n 1")
	if err != nil {
		return 0, 0
	}
	fields := strings.Fields(strings.TrimSpace(out))
	// Format: Filesystem 1K-blocks Used Available Use% Mounted
	if len(fields) >= 4 {
		totalKB, err1 := strconv.ParseInt(fields[1], 10, 64)
		availKB, err2 := strconv.ParseInt(fields[3], 10, 64)
		if err1 == nil && err2 == nil && totalKB > 0 {
			return totalKB * 1024, availKB * 1024
		}
	}
	return 0, 0
}

// ListFiles lists immediate children of remoteDir on the Android device.
func (c *Client) ListFiles(ctx context.Context, serial, remoteDir string) (string, []FileEntry, error) {
	cleanDir, err := SanitizeRemotePath(remoteDir)
	if err != nil {
		return "", nil, err
	}

	cmdStr := fmt.Sprintf(
		"cd %s && (find . -maxdepth 1 -mindepth 1 -exec stat -c '%%F|%%s|%%Y|%%n' {} + 2>/dev/null || true)",
		shellSingleQuote(cleanDir),
	)
	out, err := c.runDevice(ctx, serial, "shell", cmdStr)
	if err != nil {
		return cleanDir, nil, fmt.Errorf("list %s: %w", cleanDir, err)
	}

	entries := parseStatListing(cleanDir, out)
	return cleanDir, entries, nil
}

func parseStatListing(baseDir, raw string) []FileEntry {
	entries := make([]FileEntry, 0)
	scanner := bufio.NewScanner(strings.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "|", 4)
		if len(parts) != 4 {
			continue
		}
		fileType := strings.ToLower(strings.TrimSpace(parts[0]))
		size, _ := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		modSec, _ := strconv.ParseInt(strings.TrimSpace(parts[2]), 10, 64)
		name := strings.TrimPrefix(parts[3], "./")
		if name == "" || name == "." || name == ".." {
			continue
		}
		isDir := strings.Contains(fileType, "directory")
		entries = append(entries, FileEntry{
			Name:    name,
			Path:    path.Join(baseDir, name),
			IsDir:   isDir,
			Size:    size,
			ModTime: modSec * 1000,
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return entries
}

// PushFile uploads a local file onto remoteDir on the Android device over USB.
func (c *Client) PushFile(ctx context.Context, serial, localPath, remoteDir, destName string) (TransferResult, error) {
	cleanDir, err := SanitizeRemotePath(remoteDir)
	if err != nil {
		return TransferResult{}, err
	}
	safeLocal, err := ValidateLocalHostPath(localPath)
	if err != nil {
		return TransferResult{}, err
	}
	localPath = safeLocal
	if destName == "" {
		destName = filepath.Base(localPath)
	}
	destName = strings.TrimSpace(destName)
	if err := validateLocalFilename(destName); err != nil {
		return TransferResult{}, fmt.Errorf("invalid destination filename: %w", err)
	}

	st, err := os.Stat(localPath)
	if err != nil {
		return TransferResult{}, fmt.Errorf("stat local file: %w", err)
	}
	var totalSize int64
	if st.IsDir() {
		_ = filepath.Walk(localPath, func(_ string, info os.FileInfo, werr error) error {
			if werr == nil && !info.IsDir() {
				totalSize += info.Size()
			}
			return nil
		})
	} else {
		totalSize = st.Size()
	}
	remotePath := path.Join(cleanDir, destName)

	start := time.Now()
	if _, err := c.runDevice(ctx, serial, "push", localPath, remotePath); err != nil {
		return TransferResult{}, fmt.Errorf("adb push %s: %w", destName, err)
	}
	elapsed := time.Since(start)
	bps := float64(totalSize) / maxSeconds(elapsed)

	return TransferResult{
		Name:        destName,
		RemotePath:  remotePath,
		LocalPath:   localPath,
		SizeBytes:   totalSize,
		DurationMs:  elapsed.Milliseconds(),
		BytesPerSec: bps,
	}, nil
}

// PullFile downloads remotePath from the Android device to either exactLocalPath (Save As dialog)
// or inside localDir (defaulting to user's Downloads).
func (c *Client) PullFile(ctx context.Context, serial, remotePath, localDir, exactLocalPath string) (TransferResult, error) {
	cleanRemote, err := SanitizeRemotePath(remotePath)
	if err != nil {
		return TransferResult{}, err
	}
	if isStorageRoot(cleanRemote) {
		return TransferResult{}, errors.New("cannot pull an entire storage root; select a specific file or subfolder")
	}

	var targetLocal string
	if strings.TrimSpace(exactLocalPath) != "" {
		safeExact, err := ValidateLocalHostPath(exactLocalPath)
		if err != nil {
			return TransferResult{}, err
		}
		if err := validateLocalFilename(filepath.Base(safeExact)); err != nil {
			return TransferResult{}, err
		}
		targetLocal = safeExact
		if err := mkdirAsRealUser(filepath.Dir(targetLocal)); err != nil {
			return TransferResult{}, fmt.Errorf("prepare destination folder: %w", err)
		}
	} else {
		if strings.TrimSpace(localDir) == "" {
			localDir = DefaultDownloadsDir()
		}
		safeDir, err := ValidateLocalHostPath(localDir)
		if err != nil {
			return TransferResult{}, err
		}
		localDir = safeDir
		if err := mkdirAsRealUser(localDir); err != nil {
			return TransferResult{}, fmt.Errorf("prepare local download folder %s: %w", localDir, err)
		}
		baseName := path.Base(cleanRemote)
		if err := validateLocalFilename(baseName); err != nil {
			return TransferResult{}, fmt.Errorf("unsafe remote filename: %w", err)
		}
		candidate := uniqueLocalPath(localDir, baseName)
		rel, err := filepath.Rel(localDir, candidate)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return TransferResult{}, errors.New("resolved download path escapes destination folder")
		}
		targetLocal = candidate
	}

	start := time.Now()
	if _, err := c.runDevice(ctx, serial, "pull", cleanRemote, targetLocal); err != nil {
		return TransferResult{}, fmt.Errorf("adb pull %s: %w", path.Base(cleanRemote), err)
	}
	elapsed := time.Since(start)

	var totalSize int64
	if st, err := os.Stat(targetLocal); err == nil {
		if st.IsDir() {
			_ = filepath.Walk(targetLocal, func(_ string, info os.FileInfo, werr error) error {
				if werr == nil && !info.IsDir() {
					totalSize += info.Size()
				}
				return nil
			})
		} else {
			totalSize = st.Size()
		}
	}

	return TransferResult{
		Name:        filepath.Base(targetLocal),
		RemotePath:  cleanRemote,
		LocalPath:   targetLocal,
		SizeBytes:   totalSize,
		DurationMs:  elapsed.Milliseconds(),
		BytesPerSec: float64(totalSize) / maxSeconds(elapsed),
	}, nil
}

// MakeDir creates a directory inside Android shared storage.
func (c *Client) MakeDir(ctx context.Context, serial, remotePath string) (string, error) {
	cleanPath, err := SanitizeRemotePath(remotePath)
	if err != nil {
		return "", err
	}
	if _, err := c.runDevice(ctx, serial, "shell", "mkdir -p "+shellSingleQuote(cleanPath)); err != nil {
		return "", fmt.Errorf("mkdir %s: %w", cleanPath, err)
	}
	return cleanPath, nil
}

// DeletePath removes a file or directory inside Android shared storage (never root).
func (c *Client) DeletePath(ctx context.Context, serial, remotePath string) error {
	cleanPath, err := SanitizeRemotePath(remotePath)
	if err != nil {
		return err
	}
	if isStorageRoot(cleanPath) {
		return errors.New("refusing to delete storage root")
	}
	if _, err := c.runDevice(ctx, serial, "shell", "rm -rf "+shellSingleQuote(cleanPath)); err != nil {
		return fmt.Errorf("delete %s: %w", cleanPath, err)
	}
	return nil
}

func isStorageRoot(cleanPath string) bool {
	if cleanPath == DefaultStorageRoot || cleanPath == "/sdcard" {
		return true
	}
	if strings.HasPrefix(cleanPath, "/storage/") {
		rest := strings.TrimPrefix(cleanPath, "/storage/")
		return !strings.Contains(rest, "/")
	}
	return false
}

func uniqueLocalPath(dir, name string) string {
	candidate := filepath.Join(dir, name)
	if _, err := os.Stat(candidate); os.IsNotExist(err) {
		return candidate
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 1; i <= 999; i++ {
		next := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if _, err := os.Stat(next); os.IsNotExist(err) {
			return next
		}
	}
	return candidate
}

func maxSeconds(d time.Duration) float64 {
	sec := d.Seconds()
	if sec < 0.001 {
		return 0.001
	}
	return sec
}
