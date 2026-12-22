const MRVH_MAGIC = 0x4d525648; // "MRVH"

export function isWebCodecsAvailable() {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof window.VideoDecoder === 'function' &&
    typeof window.EncodedVideoChunk === 'function'
  );
}

function hex2(b) {
  return b.toString(16).toUpperCase().padStart(2, '0');
}

export function extractCodecFromAvcc(avcc) {
  // ISO/IEC 14496-15 avcC: [0]=version(1), [1]=profile, [2]=compat, [3]=level, ...
  if (!avcc || avcc.byteLength < 4 || avcc[0] !== 1) return null;
  return `avc1.${hex2(avcc[1])}${hex2(avcc[2])}${hex2(avcc[3])}`;
}

export function bytesEqual(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function parseMrvhPacket(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 20) return null;
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, false) !== MRVH_MAGIC) return null;

  const flags = view.getUint8(4);
  const codecId = view.getUint8(5);
  const avccLen = view.getUint16(6, false);
  const ptsMs = view.getUint32(8, false);
  const seq = view.getUint32(12, false);
  const dataLen = view.getUint32(16, false);

  if (codecId !== 1 || avccLen > 4096 || dataLen === 0 || 20 + avccLen + dataLen > arrayBuffer.byteLength) {
    return null;
  }

  const avcc = avccLen > 0 ? new Uint8Array(arrayBuffer, 20, avccLen) : null;
  const payload = new Uint8Array(arrayBuffer, 20 + avccLen, dataLen);

  return {
    isKey: (flags & 0x01) !== 0,
    hasAvcc: (flags & 0x02) !== 0 && avccLen > 0,
    ptsMs,
    seq,
    avcc,
    payload,
  };
}

export async function probeH264Support(codecString = 'avc1.42001F') {
  if (!isWebCodecsAvailable()) return { supported: false, hardware: false };
  const configs = [
    { codec: codecString, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true },
    { codec: codecString, optimizeForLatency: true },
  ];
  for (let i = 0; i < configs.length; i += 1) {
    try {
      const res = await window.VideoDecoder.isConfigSupported(configs[i]);
      if (res && res.supported) {
        return { supported: true, hardware: i === 0, config: configs[i] };
      }
    } catch {
      // Try next fallback config.
    }
  }
  return { supported: false, hardware: false };
}

export class H264Player {
  constructor({ canvas, onFirstFrame = () => {}, onRequestKeyframe = () => {}, onFatalError = () => {} }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onFirstFrame = onFirstFrame;
    this.onRequestKeyframe = onRequestKeyframe;
    this.onFatalError = onFatalError;
    this.decoder = null;
    this.currentAvcc = null;
    this.waitingForKey = true;
    this.consecutiveErrors = 0;
    this.firstFrameSeen = false;
    this.configuring = false;
  }

  reset() {
    this.waitingForKey = true;
    if (this.decoder && this.decoder.state === 'configured') {
      try {
        this.decoder.reset();
      } catch {
        this.close();
      }
    }
  }

  close() {
    this.waitingForKey = true;
    this.currentAvcc = null;
    this.firstFrameSeen = false;
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // Ignore close errors.
      }
      this.decoder = null;
    }
  }

  ensureDecoder(avcc) {
    const codec = extractCodecFromAvcc(avcc) || 'avc1.42001F';
    if (this.decoder && this.decoder.state === 'configured' && bytesEqual(this.currentAvcc, avcc)) {
      return true;
    }

    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // Ignore.
      }
      this.decoder = null;
    }

    try {
      const decoder = new window.VideoDecoder({
        output: (videoFrame) => {
          try {
            if (!this.ctx) return;
            const w = videoFrame.displayWidth;
            const h = videoFrame.displayHeight;
            if (this.canvas.width !== w || this.canvas.height !== h) {
              this.canvas.width = w;
              this.canvas.height = h;
            }
            this.ctx.drawImage(videoFrame, 0, 0, w, h);
            this.consecutiveErrors = 0;
            if (!this.firstFrameSeen) {
              this.firstFrameSeen = true;
              this.onFirstFrame(w, h);
            }
          } finally {
            videoFrame.close();
          }
        },
        error: () => {
          this.consecutiveErrors += 1;
          this.waitingForKey = true;
          if (this.consecutiveErrors >= 2) {
            this.close();
            this.onFatalError('WebCodecs decoder failed twice; falling back to JPEG.');
          } else {
            this.onRequestKeyframe();
          }
        },
      });

      const baseConfig = {
        codec,
        description: avcc.slice().buffer,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
      };
      try {
        decoder.configure(baseConfig);
      } catch {
        delete baseConfig.hardwareAcceleration;
        decoder.configure(baseConfig);
      }

      this.decoder = decoder;
      this.currentAvcc = avcc.slice();
      return true;
    } catch (err) {
      this.consecutiveErrors += 1;
      if (this.consecutiveErrors >= 2) {
        this.onFatalError(err?.message || 'WebCodecs configure failed.');
      }
      return false;
    }
  }

  pushPacket(arrayBuffer) {
    const pkt = parseMrvhPacket(arrayBuffer);
    if (!pkt) return { ok: false, bytes: 0 };

    if (this.decoder && this.decoder.decodeQueueSize > 6) {
      this.reset();
      this.onRequestKeyframe();
      return { ok: false, bytes: arrayBuffer.byteLength };
    }

    if (this.waitingForKey) {
      if (!pkt.isKey || !pkt.avcc) {
        this.onRequestKeyframe();
        return { ok: false, bytes: arrayBuffer.byteLength };
      }
      if (!this.ensureDecoder(pkt.avcc)) {
        return { ok: false, bytes: arrayBuffer.byteLength };
      }
      this.waitingForKey = false;
    } else if (pkt.isKey && pkt.avcc && !bytesEqual(this.currentAvcc, pkt.avcc)) {
      if (!this.ensureDecoder(pkt.avcc)) {
        return { ok: false, bytes: arrayBuffer.byteLength };
      }
    }

    if (!this.decoder || this.decoder.state !== 'configured') {
      this.waitingForKey = true;
      this.onRequestKeyframe();
      return { ok: false, bytes: arrayBuffer.byteLength };
    }

    try {
      const chunk = new window.EncodedVideoChunk({
        type: pkt.isKey ? 'key' : 'delta',
        timestamp: pkt.ptsMs * 1000,
        data: pkt.payload,
      });
      this.decoder.decode(chunk);
      return { ok: true, bytes: arrayBuffer.byteLength, isKey: pkt.isKey };
    } catch {
      this.consecutiveErrors += 1;
      this.waitingForKey = true;
      if (this.consecutiveErrors >= 2) {
        this.close();
        this.onFatalError('WebCodecs decode error; falling back to JPEG.');
      } else {
        this.onRequestKeyframe();
      }
      return { ok: false, bytes: arrayBuffer.byteLength };
    }
  }
}
