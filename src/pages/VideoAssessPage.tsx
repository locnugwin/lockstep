import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useNavigate } from 'react-router';
import { BackButton } from '@/components/BackButton';
import { assessVideo, type AssessPhase, type AssessProgress } from '@/assess/assessVideo';
import { handOff } from '@/assess/handoff';
import { usePoseEstimator, type PoseEstimator } from '@/pose/usePoseLandmarker';

/**
 * /assess: upload a video of a walk. The ring follows the real work (opening the video, a
 * first look to check it is a walk, tracking every frame, building the walk, Melissa's notes),
 * so a longer video takes visibly longer; then /assess/review plays Melissa's review of it, or
 * her explanation of why she can't review it.
 */

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|ogv)$/i;

let activeVideoUrl: string | null = null;

type AssessmentJob = {
  id: string;
  videoUrl: string;
  fileName: string;
  fileSize: number;
};

function isVideoFile(file: File) {
  return file.type.startsWith('video/') || VIDEO_EXT.test(file.name);
}

function stageVideo(file: File) {
  if (activeVideoUrl) URL.revokeObjectURL(activeVideoUrl);
  activeVideoUrl = URL.createObjectURL(file);
  return activeVideoUrl;
}

function releaseVideo(url: string) {
  if (activeVideoUrl === url) {
    URL.revokeObjectURL(url);
    activeVideoUrl = null;
  }
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function firstVideo(files: FileList) {
  return Array.from(files).find(isVideoFile) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function VideoAssessPage() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [dragDepth, setDragDepth] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<AssessmentJob | null>(null);
  const [progress, setProgress] = useState<AssessProgress>({ phase: 'opening', fraction: 0, detail: null, eta: null });

  // the pose model loads as soon as the page opens, so it is usually ready by the time a video is chosen
  const model = usePoseEstimator('rtmpose');
  const modelRef = useRef(model);
  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  const dragging = dragDepth > 0;

  useEffect(() => {
    const video = videoRef.current;
    if (!job || !video) return;
    const abort = new AbortController();
    const estimator = async (): Promise<PoseEstimator> => {
      for (;;) {
        const m = modelRef.current;
        if (m.status === 'ready') return m.estimator;
        if (m.status === 'error') throw new Error(`The pose model couldn't load: ${m.error}`);
        if (abort.signal.aborted) throw new Error('cancelled');
        await sleep(100);
      }
    };
    assessVideo(video, { estimator, signal: abort.signal, onProgress: setProgress })
      .then(async (result) => {
        if (abort.signal.aborted) return;
        // let the ring land on 100% before the page changes
        setProgress((p) => ({ ...p, fraction: 1, eta: null }));
        await sleep(350);
        if (abort.signal.aborted) return;
        handOff({ id: job.id, videoUrl: job.videoUrl, fileName: job.fileName, result });
        navigate('/assess/review', { state: { id: job.id } });
      })
      .catch((e: unknown) => {
        if (abort.signal.aborted) return;
        console.error('Assessment failed', e);
        releaseVideo(job.videoUrl);
        setJob(null);
        setError(`Something went wrong while reviewing that video: ${e instanceof Error ? e.message : String(e)}. Please try again.`);
      });
    return () => abort.abort();
  }, [job, navigate]);

  function startAssessment(file: File) {
    if (!isVideoFile(file)) {
      setError('That file isn’t a video. Choose an MP4, MOV, or WebM.');
      return;
    }

    setError(null);
    setProgress({ phase: 'opening', fraction: 0, detail: null, eta: null });
    setJob({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      videoUrl: stageVideo(file),
      fileName: file.name,
      fileSize: file.size,
    });
  }

  function cancelAssessment() {
    if (job) releaseVideo(job.videoUrl);
    setJob(null);
    setProgress({ phase: 'opening', fraction: 0, detail: null, eta: null });
  }

  function onInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) startAssessment(file);
  }

  function onDragEnter(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragDepth((depth) => depth + 1);
  }

  function onDragOver(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function onDragLeave(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragDepth((depth) => Math.max(0, depth - 1));
  }

  function onDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragDepth(0);
    const file = firstVideo(event.dataTransfer.files);
    if (!file) {
      if (event.dataTransfer.files.length > 0) {
        setError('That file isn’t a video. Choose an MP4, MOV, or WebM.');
      }
      return;
    }
    startAssessment(file);
  }

  if (job) {
    return (
      <>
        <AssessingScreen fileName={job.fileName} fileSize={job.fileSize} progress={progress} onCancel={cancelAssessment} />
        {/* the copy the analysis seeks through, frame by frame: kept out of sight */}
        <video
          key={job.id}
          ref={videoRef}
          src={job.videoUrl}
          muted
          playsInline
          preload="auto"
          aria-hidden
          className="pointer-events-none fixed top-0 left-0 h-px w-px opacity-0"
        />
      </>
    );
  }

  return (
    <main
      className="flex h-full items-center justify-center p-4"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <BackButton className="absolute top-4 left-4 md:top-6 md:left-6" />
      <div className="flex w-full max-w-xl flex-col items-center gap-8">
        <div className="text-center">
          <h1 className="text-5xl font-semibold tracking-tight md:text-6xl">Video Assessment</h1>
          <p className="mt-3 text-ink-soft">Upload a video of you walking and Melissa will go through it with you.</p>
        </div>

        <input ref={inputRef} type="file" accept="video/*,.mkv,.mov,.m4v" className="hidden" onChange={onInputChange} />

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          aria-describedby={error ? 'video-upload-error' : 'video-upload-tips'}
          className={`flex min-h-72 w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-3xl border-2 border-dashed px-6 text-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide ${
            dragging ? 'border-tide bg-tide-soft' : 'border-panel-edge bg-panel hover:border-tide'
          }`}
        >
          <UploadMark />
          <span className="text-xl font-medium">{dragging ? 'Release to start the assessment' : 'Upload video'}</span>
          <span className="text-ink-soft">or click to browse</span>
        </button>

        <p id="video-upload-tips" className="max-w-md text-center text-sm text-ink-soft">
          Melissa reviews up to a minute's worth of content, but please record at least 10 seconds of your walk, ideally from the side.
        </p>

        {error ? (
          <p id="video-upload-error" role="alert" className="text-center text-sm font-medium text-ink">
            {error}
          </p>
        ) : null}
      </div>
    </main>
  );
}

const PHASES: { phase: AssessPhase[]; label: string }[] = [
  { phase: ['opening', 'checking'], label: 'Checking that it’s a walk' },
  { phase: ['tracking'], label: 'Following your steps' },
  { phase: ['building'], label: 'Building your walk' },
  { phase: ['notes'], label: 'Melissa’s review' },
];
const ORDER: AssessPhase[] = ['opening', 'checking', 'tracking', 'building', 'notes'];

function eta(seconds: number) {
  if (seconds < 8) return 'a few seconds left';
  if (seconds < 50) return `about ${Math.round(seconds / 5) * 5} seconds left`;
  const min = Math.max(1, Math.round(seconds / 60));
  return `about ${min} minute${min > 1 ? 's' : ''} left`;
}

function AssessingScreen({ fileName, fileSize, progress, onCancel }: { fileName: string; fileSize: number; progress: AssessProgress; onCancel: () => void }) {
  const at = ORDER.indexOf(progress.phase);
  const current = PHASES.find((p) => p.phase.includes(progress.phase));
  return (
    <main className="relative flex h-full items-center justify-center p-4">
      <BackButton onClick={onCancel} className="absolute top-4 left-4 md:top-6 md:left-6" />
      <div className="flex w-full max-w-md flex-col items-center gap-6 text-center">
        <ProgressRing progress={progress.fraction} />
        <div>
          <h1 className="text-3xl font-semibold tracking-tight md:text-4xl" aria-live="polite">
            {current?.label ?? 'Assessing video'}
          </h1>
          <p className="mt-2 min-h-5 text-sm text-ink-soft tabular-nums">
            {progress.detail}
            {progress.detail && progress.eta !== null ? ' · ' : ''}
            {progress.eta !== null ? eta(progress.eta) : ''}
          </p>
        </div>

        <ol className="flex w-full max-w-xs flex-col gap-2 text-left text-sm">
          {PHASES.map((p) => {
            const first = ORDER.indexOf(p.phase[0]);
            const last = ORDER.indexOf(p.phase[p.phase.length - 1]);
            const state = at > last ? 'done' : at >= first ? 'active' : 'waiting';
            return (
              <li key={p.label} className={`flex items-center gap-3 ${state === 'waiting' ? 'text-ink-soft/60' : 'text-ink'}`}>
                <StepMark state={state} />
                <span className={state === 'active' ? 'font-medium' : ''}>{p.label}</span>
              </li>
            );
          })}
        </ol>

        <p className="max-w-full truncate text-sm text-ink-soft">
          {fileName}
          <span aria-hidden> · </span>
          <span className="sr-only">, </span>
          {formatBytes(fileSize)}
        </p>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full px-4 py-1.5 text-sm font-medium text-tide transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
        >
          Cancel
        </button>
      </div>
    </main>
  );
}

function StepMark({ state }: { state: 'done' | 'active' | 'waiting' }) {
  if (state === 'done')
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-tide text-white" aria-label="done">
        <svg viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m2.5 6.5 2.2 2.2 4.8-5" />
        </svg>
      </span>
    );
  if (state === 'active') return <span className="size-5 shrink-0 animate-spin rounded-full border-2 border-tide-soft border-t-tide" aria-label="in progress" />;
  return <span className="size-5 shrink-0 rounded-full border-2 border-panel-edge" aria-label="waiting" />;
}

function ProgressRing({ progress }: { progress: number }) {
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - progress);
  const percent = Math.round(progress * 100);

  return (
    <div className="relative h-36 w-36" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Assessment progress">
      <svg viewBox="0 0 120 120" className="h-full w-full">
        <circle cx="60" cy="60" r={radius} className="fill-none stroke-panel-edge" strokeWidth="8" />
        <circle
          cx="60"
          cy="60"
          r={radius}
          className="fill-none stroke-tide transition-[stroke-dashoffset] duration-300 ease-out"
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 60 60)"
        />
      </svg>
      <div className="absolute inset-0 flex items-center justify-center text-2xl font-semibold tabular-nums">
        {percent}
        <span className="mt-1 text-sm">%</span>
      </div>
    </div>
  );
}

function UploadMark() {
  return (
    <svg viewBox="0 0 48 48" className="h-12 w-12 text-tide" fill="none" aria-hidden>
      <rect x="6" y="10" width="36" height="28" rx="6" stroke="currentColor" strokeWidth="2.5" />
      <path d="M24 30V16m0 0-5 5m5-5 5 5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
