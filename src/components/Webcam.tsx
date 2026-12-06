import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLivePose, type LivePoseFrame } from '@/pose/useLivePose';

type Status = 'idle' | 'starting' | 'live' | 'error';

type WebcamFeedProps = {
  /** each tracked pose frame (null when no one is in view); e.g. to feed the coach */
  onPose?: (frame: LivePoseFrame | null) => void;
  /** the camera turned on or off */
  onLive?: (live: boolean) => void;
  /** the pose model in use, once it's loaded (e.g. "RTMPose-m · webgpu") */
  onModel?: (label: string) => void;
  /** to read frames from the camera (e.g. a close-up of a raised hand) */
  videoRef?: RefObject<HTMLVideoElement | null>;
  /** drawn over the feed (not mirrored) */
  children?: ReactNode;
};

export function WebcamFeed({ onPose, onLive, onModel, videoRef: outerVideoRef, children }: WebcamFeedProps = {}) {
  const innerVideoRef = useRef<HTMLVideoElement>(null);
  const videoRef = outerVideoRef ?? innerVideoRef;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);

  // RTMPose-m starts loading as soon as the page mounts, so it's usually ready by the
  // time the camera is; it only runs while the camera is live.
  const pose = useLivePose(videoRef, canvasRef, { active: status === 'live', onFrame: onPose });
  const modelLabel = pose.model === 'ready' ? pose.label : null;
  useEffect(() => {
    if (modelLabel) onModel?.(modelLabel);
  }, [modelLabel, onModel]);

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
      onLive?.(true);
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
    onLive?.(false);
  }

  // free the camera when the user leaves the page
  useEffect(() => () => streamRef.current?.getTracks().forEach((t) => t.stop()), []);

  return (
    <div className="absolute inset-0 bg-ink">
      {/* personal preference to mirror the video; the skeleton is mirrored with it.
          Video and canvas share the same box + object-contain so the overlay lines up. */}
      <div className="absolute inset-0 -scale-x-100">
        <video ref={videoRef} muted playsInline className="h-full w-full object-contain" />
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        />
      </div>

      <div className="absolute left-4 top-4 flex flex-wrap gap-2 text-xs">
        {pose.model === 'loading' && <Badge>Loading pose model…</Badge>}
        {pose.model === 'error' && <Badge tone="warn">Pose model error: {pose.error}</Badge>}
        {status === 'live' && pose.model === 'ready' && (
          <>
            <Badge>{pose.fps.toFixed(0)} fps</Badge>
            {!pose.detected && <Badge tone="warn">No person detected</Badge>}
          </>
        )}
      </div>

      {status === 'live' && children}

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

function Badge({ children, tone }: { children: ReactNode; tone?: 'warn' }) {
  const cls = tone === 'warn' ? 'bg-amber-500/90 text-black' : 'bg-black/60 text-white/90';
  return <span className={`rounded-md px-2 py-1 font-medium backdrop-blur ${cls}`}>{children}</span>;
}

function describe(err: unknown) {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Camera permission was denied. Allow it in the address bar and try again.';
    if (err.name === 'NotFoundError') return 'No camera was found.';
    if (err.name === 'NotReadableError') return 'The camera is in use by another app (Zoom, FaceTime…). Close it and try again.';
  }
  return err instanceof Error ? err.message : String(err);
}
