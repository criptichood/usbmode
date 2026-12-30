package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
)

// BatchFailure describes a single item that failed inside a batch file operation.
type BatchFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
	Code  string `json:"code"`
}

func (s *Service) resolveFileTarget(ctx context.Context, serial string) (*adb.Client, string, error) {
	client, err := s.getADBClient()
	if err != nil {
		return nil, "", err
	}
	devices, err := client.ListDevicesLight(ctx)
	if err != nil {
		return nil, "", err
	}
	var ready []adb.Device
	for _, d := range devices {
		if serial != "" && d.Serial == serial {
			if d.State != "device" {
				return nil, "", fmt.Errorf("device %s is %s (unlock and allow USB debugging)", d.Serial, d.State)
			}
			return client, d.Serial, nil
		}
		if d.State == "device" {
			ready = append(ready, d)
		}
	}
	if serial != "" {
		return nil, "", fmt.Errorf("device %q not found", serial)
	}
	if len(ready) == 0 {
		return nil, "", errors.New("no authorized Android USB device detected")
	}
	return client, ready[0].Serial, nil
}

func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	serial := strings.TrimSpace(r.URL.Query().Get("serial"))
	dirPath := strings.TrimSpace(r.URL.Query().Get("path"))

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	resolvedDir, entries, err := client.ListFiles(ctx, targetSerial, dirPath)
	if err != nil {
		s.svc.addLog("error", fmt.Sprintf("Browse %s failed: %v", dirPath, err))
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	volumes, _ := client.ListStorages(ctx, targetSerial)
	if volumes == nil {
		volumes = []adb.StorageVolume{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"serial":        targetSerial,
		"path":          resolvedDir,
		"downloads_dir": adb.DefaultDownloadsDir(),
		"volumes":       volumes,
		"entries":       entries,
	})
}

const (
	maxJSONBodyBytes    = 1 << 20 // 1 MiB cap for JSON control/file API requests
	maxBatchItems       = 500     // Max items in bulk download or drag-drop push
	maxUploadFiles      = 256     // Max files in a single multipart upload
	maxUploadTotalBytes = 4 << 30 // 4 GiB total multipart upload cap
)

func (s *Server) acquireFileOpSlot(w http.ResponseWriter) (func(), bool) {
	if s.fileSem == nil {
		return func() {}, true
	}
	select {
	case s.fileSem <- struct{}{}:
		return func() { <-s.fileSem }, true
	default:
		writeAPIError(w, http.StatusTooManyRequests, ErrCodeOperationFailed, "too many concurrent file transfers in progress; please wait for the current transfer to finish")
		return nil, false
	}
}

func (s *Server) handleUploadFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	releaseSlot, ok := s.acquireFileOpSlot(w)
	if !ok {
		return
	}
	defer releaseSlot()
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadTotalBytes)

	// Stream multipart upload (keeps RAM tiny even for large videos/ISOs).
	mr, err := r.MultipartReader()
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "expected multipart/form-data upload")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	serial := strings.TrimSpace(r.URL.Query().Get("serial"))
	remoteDir := strings.TrimSpace(r.URL.Query().Get("path"))
	type stagedFile struct {
		name    string
		tmpPath string
	}
	var pending []stagedFile
	defer func() {
		for _, f := range pending {
			_ = os.Remove(f.tmpPath)
		}
	}()

	var client *adb.Client
	var targetSerial string
	results := make([]adb.TransferResult, 0)
	failures := make([]BatchFailure, 0)
	fileCount := 0

	pushOne := func(f stagedFile) {
		defer os.Remove(f.tmpPath)
		if client == nil {
			var err error
			client, targetSerial, err = s.svc.resolveFileTarget(ctx, serial)
			if err != nil {
				failures = append(failures, BatchFailure{
					Path:  f.name,
					Error: err.Error(),
					Code:  classifyError(err),
				})
				return
			}
		}
		res, err := client.PushFile(ctx, targetSerial, f.tmpPath, remoteDir, f.name)
		if err != nil {
			s.svc.addLog("error", fmt.Sprintf("USB upload %s failed: %v", f.name, err))
			failures = append(failures, BatchFailure{
				Path:  f.name,
				Error: err.Error(),
				Code:  classifyError(err),
			})
			return
		}
		s.svc.addLog("info", fmt.Sprintf("Uploaded %s (%s) → %s at %s",
			res.Name, metrics.FormatBytes(uint64(res.SizeBytes)), res.RemotePath, metrics.FormatRate(res.BytesPerSec)))
		results = append(results, res)
	}

	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, fmt.Sprintf("read upload stream: %v", err))
			return
		}
		switch part.FormName() {
		case "serial":
			b, _ := io.ReadAll(io.LimitReader(part, 128))
			serial = strings.TrimSpace(string(b))
		case "path":
			b, _ := io.ReadAll(io.LimitReader(part, 1024))
			remoteDir = strings.TrimSpace(string(b))
		case "file", "files":
			fileCount++
			if fileCount > maxUploadFiles {
				_ = part.Close()
				writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, fmt.Sprintf("too many files in one upload (max %d)", maxUploadFiles))
				return
			}
			fname := filepath.Base(strings.TrimSpace(part.FileName()))
			if fname == "" || fname == "." || fname == ".." {
				_ = part.Close()
				continue
			}
			tmp, err := os.CreateTemp("", "usbmode-upload-*")
			if err != nil {
				_ = part.Close()
				writeAPIError(w, http.StatusInternalServerError, ErrCodeTransferFailed, fmt.Sprintf("stage temp file: %v", err))
				return
			}
			if _, err := io.Copy(tmp, part); err != nil {
				_ = tmp.Close()
				_ = os.Remove(tmp.Name())
				_ = part.Close()
				writeAPIError(w, http.StatusBadRequest, ErrCodeTransferFailed, fmt.Sprintf("write temp file: %v", err))
				return
			}
			if err := adb.FinalizeTempFileForRealUser(tmp); err != nil {
				_ = tmp.Close()
				_ = os.Remove(tmp.Name())
				_ = part.Close()
				writeAPIError(w, http.StatusInternalServerError, ErrCodeTransferFailed, fmt.Sprintf("prepare temp file permissions: %v", err))
				return
			}
			if err := tmp.Close(); err != nil {
				_ = os.Remove(tmp.Name())
				_ = part.Close()
				writeAPIError(w, http.StatusInternalServerError, ErrCodeTransferFailed, fmt.Sprintf("flush temp file: %v", err))
				return
			}
			_ = part.Close()
			staged := stagedFile{name: fname, tmpPath: tmp.Name()}
			// Push and remove each staged file immediately once destination is known so /tmp never fills up.
			if remoteDir != "" {
				pushOne(staged)
			} else {
				pending = append(pending, staged)
			}
			continue
		}
		_ = part.Close()
	}

	for _, f := range pending {
		pushOne(f)
	}

	if len(results) == 0 && len(failures) == 0 {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "no file attached to upload")
		return
	}
	if len(failures) > 0 {
		status := http.StatusMultiStatus
		if len(results) == 0 {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, map[string]any{
			"error":    failures[0].Error,
			"code":     failures[0].Code,
			"uploaded": results,
			"failed":   failures,
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"uploaded": results,
	})
}

func (s *Server) handlePushPaths(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	releaseSlot, ok := s.acquireFileOpSlot(w)
	if !ok {
		return
	}
	defer releaseSlot()
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial     string   `json:"serial"`
		RemoteDir  string   `json:"remote_dir"`
		LocalPaths []string `json:"local_paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}
	if len(req.LocalPaths) == 0 {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "local_paths is empty")
		return
	}
	if len(req.LocalPaths) > maxBatchItems {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, fmt.Sprintf("too many paths in batch (max %d)", maxBatchItems))
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Minute)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	results := make([]adb.TransferResult, 0, len(req.LocalPaths))
	failures := make([]BatchFailure, 0)
	for _, lp := range req.LocalPaths {
		trimmed := strings.TrimSpace(lp)
		if trimmed == "" {
			continue
		}
		cleaned := filepath.Clean(trimmed)
		res, err := client.PushFile(ctx, targetSerial, cleaned, req.RemoteDir, filepath.Base(cleaned))
		if err != nil {
			s.svc.addLog("error", fmt.Sprintf("USB push %s failed: %v", filepath.Base(cleaned), err))
			failures = append(failures, BatchFailure{
				Path:  cleaned,
				Error: err.Error(),
				Code:  classifyError(err),
			})
			continue
		}
		res.LocalPath = cleaned
		s.svc.addLog("info", fmt.Sprintf("Uploaded %s (%s) → %s at %s",
			res.Name, metrics.FormatBytes(uint64(res.SizeBytes)), res.RemotePath, metrics.FormatRate(res.BytesPerSec)))
		results = append(results, res)
	}

	if len(failures) > 0 {
		status := http.StatusMultiStatus
		if len(results) == 0 {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, map[string]any{
			"error":    failures[0].Error,
			"code":     failures[0].Code,
			"uploaded": results,
			"failed":   failures,
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"uploaded": results,
	})
}

func (s *Server) handleDownloadFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	releaseSlot, ok := s.acquireFileOpSlot(w)
	if !ok {
		return
	}
	defer releaseSlot()
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial     string `json:"serial"`
		RemotePath string `json:"remote_path"`
		LocalDir   string `json:"local_dir"`
		LocalPath  string `json:"local_path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}
	if strings.TrimSpace(req.RemotePath) == "" {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "remote_path is required")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	res, err := client.PullFile(ctx, targetSerial, req.RemotePath, req.LocalDir, req.LocalPath)
	if err != nil {
		s.svc.addLog("error", fmt.Sprintf("USB download %s failed: %v", req.RemotePath, err))
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	s.svc.addLog("info", fmt.Sprintf("Downloaded %s (%s) → %s at %s",
		res.Name, metrics.FormatBytes(uint64(res.SizeBytes)), res.LocalPath, metrics.FormatRate(res.BytesPerSec)))
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleDownloadBulk(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	releaseSlot, ok := s.acquireFileOpSlot(w)
	if !ok {
		return
	}
	defer releaseSlot()
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
		Items  []struct {
			RemotePath string `json:"remote_path"`
			LocalDir   string `json:"local_dir"`
			LocalPath  string `json:"local_path"`
		} `json:"items"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}
	if len(req.Items) == 0 {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "items list is empty")
		return
	}
	if len(req.Items) > maxBatchItems {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, fmt.Sprintf("too many items in bulk download (max %d)", maxBatchItems))
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Minute)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	results := make([]adb.TransferResult, 0, len(req.Items))
	failures := make([]BatchFailure, 0)
	for _, item := range req.Items {
		res, err := client.PullFile(ctx, targetSerial, item.RemotePath, item.LocalDir, item.LocalPath)
		if err != nil {
			s.svc.addLog("error", fmt.Sprintf("Bulk download %s failed: %v", item.RemotePath, err))
			failures = append(failures, BatchFailure{
				Path:  item.RemotePath,
				Error: err.Error(),
				Code:  classifyError(err),
			})
			continue
		}
		s.svc.addLog("info", fmt.Sprintf("Downloaded %s (%s) → %s at %s",
			res.Name, metrics.FormatBytes(uint64(res.SizeBytes)), res.LocalPath, metrics.FormatRate(res.BytesPerSec)))
		results = append(results, res)
	}

	if len(failures) > 0 {
		writeJSON(w, http.StatusMultiStatus, map[string]any{
			"downloaded": results,
			"failed":     failures,
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"downloaded": results,
	})
}

func (s *Server) handleMakeDir(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
		Path   string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	created, err := client.MakeDir(ctx, targetSerial, req.Path)
	if err != nil {
		s.svc.addLog("error", fmt.Sprintf("Create folder %s failed: %v", req.Path, err))
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}
	s.svc.addLog("info", fmt.Sprintf("Created folder %s on device", created))
	writeJSON(w, http.StatusOK, map[string]string{"path": created})
}

func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
		Path   string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	if err := client.DeletePath(ctx, targetSerial, req.Path); err != nil {
		s.svc.addLog("error", fmt.Sprintf("Delete %s failed: %v", req.Path, err))
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}
	s.svc.addLog("info", fmt.Sprintf("Deleted %s on device", req.Path))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": req.Path})
}

func (s *Server) handleDeleteBulk(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string   `json:"serial"`
		Paths  []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}
	if len(req.Paths) == 0 {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "paths list is empty")
		return
	}
	if len(req.Paths) > maxBatchItems {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, fmt.Sprintf("too many paths in batch (max %d)", maxBatchItems))
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Minute)
	defer cancel()

	client, targetSerial, err := s.svc.resolveFileTarget(ctx, req.Serial)
	if err != nil {
		writeClassifiedError(w, http.StatusBadRequest, err)
		return
	}

	deleted := make([]string, 0, len(req.Paths))
	failures := make([]BatchFailure, 0)
	for _, p := range req.Paths {
		if err := client.DeletePath(ctx, targetSerial, p); err != nil {
			s.svc.addLog("error", fmt.Sprintf("Delete %s failed: %v", p, err))
			failures = append(failures, BatchFailure{
				Path:  p,
				Error: err.Error(),
				Code:  classifyError(err),
			})
			continue
		}
		s.svc.addLog("info", fmt.Sprintf("Deleted %s on device", p))
		deleted = append(deleted, p)
	}

	if len(failures) > 0 {
		writeJSON(w, http.StatusMultiStatus, map[string]any{
			"deleted": deleted,
			"failed":  failures,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"deleted": deleted,
		"failed":  []BatchFailure{},
	})
}
