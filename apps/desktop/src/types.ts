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
  metrics: MetricsSnapshot;
  history: SpeedPoint[];
  devices: AndroidDevice[];
}
