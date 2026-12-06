import type { RefObject } from 'react';
import type { CamState } from './types';

type CameraTileProps = {
  cam: CamState;
  videoRef: RefObject<HTMLVideoElement | null>;
  overlayRef: RefObject<HTMLCanvasElement | null>;
  /** 0 for camera 1 (the laptop), 1 for camera 2 (the phone) */
  index: number;
  className?: string;
};

/**
 * One camera of /live as a rounded tile (the page gives it its size): the feed (mirrored, cropped
 * to fill) with the tracked skeleton drawn over it by useLiveCams. Nothing is written on it and
 * there is nothing to press: cameras start, and come back, on their own.
 */
export function CameraTile({ cam, videoRef, overlayRef, index, className = '' }: CameraTileProps) {
  const live = cam.status === 'live';
  const name = `Camera ${index + 1}`;
  return (
    <figure aria-label={live ? `${name}: ${cam.label}` : name} className={`relative m-0 overflow-hidden rounded-3xl bg-ink ${className}`}>
      {/* mirrored, like looking in a mirror; the skeleton is mirrored with it. The canvas has the
          video's shape, so `object-cover` crops both the same way and the dots stay on the body. */}
      <div className="absolute inset-0 -scale-x-100">
        <video ref={videoRef} muted playsInline autoPlay className="h-full w-full object-cover" />
        <canvas ref={overlayRef} className="pointer-events-none absolute inset-0 h-full w-full object-cover" />
      </div>

      {!live && (
        <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-ink p-4 text-center text-sm text-white/75">
          {cam.status === 'starting' ? (
            <span className="size-2.5 rounded-full bg-frost motion-safe:animate-pulse" />
          ) : (
            <CameraOffIcon className={cam.status === 'error' ? 'text-amber-300' : 'text-white/45'} />
          )}
          <p className="max-w-[18ch] text-balance leading-snug">{cam.label}</p>
        </div>
      )}

    </figure>
  );
}

function CameraOffIcon({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`size-7 ${className}`} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3l18 18" />
      <path d="M9.5 6H14a2 2 0 0 1 2 2v2.5l4.2-2.6a.5.5 0 0 1 .8.4v7.2" />
      <path d="M16 16.5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h.5" />
    </svg>
  );
}
