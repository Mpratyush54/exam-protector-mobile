/**
 * WSFrameService.js
 * Captures camera frames using react-native-camera-kit and sends them
 * over the existing WebSocket connection as base64 JPEG.
 */
import RNFS from 'react-native-fs';

export class WSFrameService {
    constructor() {
        this.socket = null;
        this.cameraRef = null;
        this.cameraType = 'front';
        this.isCapturing = false;
        this.frameCount = 0;
        this.capturing = false; // Lock to prevent overlapping captures
    }

    /**
     * Start capturing and sending frames
     * @param {object} socket - The WebSocket connection proxy
     * @param {object} cameraRef - React ref to CameraKit Camera component
     * @param {string} cameraType - 'front' (room/face) or 'back' (desk view)
     */
    start(socket, cameraRef, cameraType = 'front', onStatus = () => {}) {
        if (this.isCapturing) {
            console.log('[WSFrame] Already capturing');
            return;
        }

        this.socket = socket;
        this.cameraRef = cameraRef;
        this.cameraType = cameraType;
        this.onStatus = onStatus;
        this.generation = (this.generation || 0) + 1;
        this.isCapturing = true;
        this.frameCount = 0;
        this.capturing = false;

        console.log('[WSFrame] Starting silent frame capture loop');
        this._captureLoop(this.generation);
    }

    setCameraType(cameraType) {
        this.cameraType = cameraType;
        console.log(`[WSFrame] Camera type now: ${cameraType}`);
    }

    async _captureLoop(generation) {
        while (this.isCapturing && generation === this.generation) {
            if (!this.capturing) {
                await this._captureAndSend(generation);
            }
            // ~5 FPS target, but adaptive: waits for capture to finish first
            await new Promise(r => setTimeout(r, 200));
        }
    }

    async _captureAndSend(generation) {
        if (!this.isCapturing || !this.cameraRef?.current) return;
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
        if (this.socket.bufferedAmount > 512 * 1024) return;
        if (this.capturing) return; // Skip if previous capture still in progress

        this.capturing = true;
        const capturedCamera = this.cameraType;

        let filePath;
        try {
            // Silent capture: patches/react-native-camera-kit+13.0.0.patch removes the
            // shutter sound and viewfinder flash from CKCamera.capture().
            const result = await this.cameraRef.current.capture({
                quality: 0.3, // Low quality = smaller files = faster
            });

            if (!result?.uri) {
                this.capturing = false;
                return;
            }

            // Get file path
            filePath = result.uri.replace('file://', '');

            // Read as base64 and send
            const base64Data = await RNFS.readFile(filePath, 'base64');
            if (!this.isCapturing || generation !== this.generation || !this.socket || this.socket.readyState !== 1) return;

            const payload = JSON.stringify({
                type: 'VIDEO_FRAME',
                data: { image: base64Data, camera: capturedCamera }
            });
            this.socket.send(payload);
            this.onStatus?.('live');

            this.frameCount++;
            if (this.frameCount === 1) {
                console.log('[WSFrame] ✅ First frame sent!');
            } else if (this.frameCount % 50 === 0) {
                console.log(`[WSFrame] Sent ${this.frameCount} frames`);
            }

            // Clean up temp file (fire and forget)

        } catch (err) {
            if (generation === this.generation) this.onStatus?.('unavailable');
            if (this.frameCount % 30 === 0) {
                console.log(`[WSFrame] Error: ${err.message}`);
            }
        } finally {
            if (filePath) {
                try { await RNFS.unlink(filePath); }
                catch (_) { this.isCapturing = false; this.onStatus?.('cleanup-failed'); }
            }
            if (generation === this.generation) this.capturing = false;
        }
    }

    stop() {
        console.log(`[WSFrame] Stopped (${this.frameCount} frames sent)`);
        this.isCapturing = false;
        this.generation = (this.generation || 0) + 1;
        this.socket = null;
        this.cameraRef = null;
        this.frameCount = 0;
        this.capturing = false;
    }
}

export default new WSFrameService();
