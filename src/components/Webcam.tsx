import { useEffect, useRef, useState } from 'react';

type Status = 'idle' | 'starting' | 'live' | 'error';

export function WebcamFeed() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setStatus('starting');
    setError(null);
    try {
      // ask to use the camera from the browser
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        audio: false,
      });
      streamRef.current = stream;
      // playback
      const video = videoRef.current!;
      video.srcObject = stream;
      await video.play();
      setStatus('live');
    } catch (err) {
      setError(describe(err));
      setStatus('error');
    }
  }

  function stop() {
    // stop the stream
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setStatus('idle');
  }

  // free the camera when the user leaves the page
  useEffect(() => () => streamRef.current?.getTracks().forEach((t) => t.stop()), []);

  return (
    <div className="absolute inset-0 bg-ink">
      {/* personal preference to mirror the video*/}
      <video
        ref={videoRef}
        muted
        playsInline
        className="h-full w-full -scale-x-100 object-contain"
      />

      {status !== 'live' ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-white">
          <button
            type="button"
            onClick={() => void start()}
            disabled={status === 'starting'}
            className="rounded-full bg-white px-6 py-3 font-medium text-ink disabled:opacity-60"
          >
            {status === 'starting' ? 'Starting camera…' : 'Start camera'}
          </button>
          {error ? <p role="alert" className="max-w-sm text-sm text-white/80">{error}</p> : null}
        </div>
      ) : (
        <button
          type="button"
          onClick={stop}
          className="absolute bottom-4 right-4 rounded-full bg-ink/75 px-4 py-2 text-sm text-white"
        >
          Stop camera
        </button>
      )}
    </div>
  );
}

function describe(err: unknown) {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Camera permission was denied. Allow it in the address bar and try again.';
    if (err.name === 'NotFoundError') return 'No camera was found.';
    if (err.name === 'NotReadableError') return 'The camera is in use by another app (Zoom, FaceTime…). Close it and try again.';
  }
  return err instanceof Error ? err.message : String(err);
}
