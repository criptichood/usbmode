export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'disconnecting'
  | 'error';

export type TunnelMode = 'tun' | 'proxy';

export interface AndroidDevice {
  serial: string;
  state: string;
  product?: string;
  model?: string;
  device_name?: string;
  abi?: string;
  vpn_active: boolean;
}

export interface MetricsSnapshot {
  bytes_rx_total: number;
  bytes_tx_total: number;
  rx_bytes_per_sec: number;
  tx_bytes_per_sec: number;
  active_streams: number;
  total_streams: number;
  timestamp: string;
}

export interface SpeedPoint {
  timestamp: number;
  rx_bytes_per_sec: number;
  tx_bytes_per_sec: number;
  active_streams: number;
}

export interface LogEntry {
  id: number;
  timestamp: number;
  level: 'info' | 'warn' | 'error' | string;
  message: string;
  code?: string;
}

export interface StatusSnapshot {
  version: string;
  pid: number;
  os: string;
  arch: string;
  elevated: boolean;
  auto_reconnect: boolean;
  state: ConnectionState;
  mode: TunnelMode;
  device?: AndroidDevice;
  tun_interface?: string;
  listen_addr?: string;
  connected_at?: number;
  uptime_sec: number;
  last_error?: string;
  last_error_code?: string;
  adb_error?: string;
  metrics: MetricsSnapshot;
  history: SpeedPoint[];
  devices: AndroidDevice[];
}

export interface StorageVolume {
  id: string;
  label: string;
  path: string;
  kind: 'internal' | 'sdcard' | string;
  total_bytes: number;
  free_bytes: number;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mod_time: number;
}

export interface FileListResponse {
  serial: string;
  path: string;
  downloads_dir: string;
  volumes: StorageVolume[];
  entries: FileEntry[];
}

export interface TransferResult {
  name: string;
  remote_path: string;
  local_path?: string;
  size_bytes: number;
  duration_ms: number;
  bytes_per_sec: number;
}

export interface BulkDownloadItem {
  remote_path: string;
  local_dir?: string;
  local_path?: string;
}

export interface BatchFailure {
  path: string;
  error: string;
  code?: string;
}

export interface BulkDownloadResponse {
  downloaded: TransferResult[];
  failed: BatchFailure[];
}

export interface BulkDeleteResponse {
  deleted: string[];
  failed: BatchFailure[];
}

export interface UsageSession {
  id: string;
  device_serial?: string;
  device_model?: string;
  mode: string;
  started_at: number;
  ended_at: number;
  duration_sec: number;
  rx_bytes: number;
  tx_bytes: number;
  active?: boolean;
}

export interface UsageData {
  sessions: UsageSession[];
  active?: UsageSession;
  total_rx_bytes?: number;
  total_tx_bytes?: number;
}
