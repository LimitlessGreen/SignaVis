// ═══════════════════════════════════════════════════════════════════════
// infrastructure/tauri/xcDownload.ts — Xeno-canto audio in SignaVis Lite
//
// The webview may not read Xeno-canto downloads (no CORS headers), the Rust
// side may (src-tauri-lite/src/xc_audio.rs). No proxy needed.
// ═══════════════════════════════════════════════════════════════════════

/** Audio file of a recording, or null when Xeno-canto has none under this number. */
export async function downloadXcAudio(
    id: string | number,
    onProgress?: (received: number, total: number) => void,
): Promise<ArrayBuffer | null> {
    const { invoke, Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<{ received: number; total: number }>();
    channel.onmessage = ({ received, total }) => onProgress?.(received, total);
    try {
        return await invoke<ArrayBuffer>('xc_download', { id: Number(id), onProgress: channel });
    } catch (e) {
        if (String(e) === 'not-found') return null;
        throw new Error(String(e));
    }
}
