export interface SystemStatus {
  mongo: boolean;
  rabbitmq: boolean;
  counts: { movies: number | null; reviews: number | null };
}

export async function fetchStatus(signal?: AbortSignal): Promise<SystemStatus> {
  const response = await fetch('/api/status', { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as SystemStatus;
}
