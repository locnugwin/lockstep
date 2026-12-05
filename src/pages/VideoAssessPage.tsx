import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useNavigate } from 'react-router';
import { BackButton } from '@/components/BackButton';

const ASSESS_MS = 4200;

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|ogv)$/i;

let activeVideoUrl: string | null = null;

type AssessmentJob = {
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

export default function VideoAssessPage() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragDepth, setDragDepth] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<AssessmentJob | null>(null);
  const [progress, setProgress] = useState(0);

  const dragging = dragDepth > 0;

  useEffect(() => {
    if (!job) return;

    const started = performance.now();
    let frame = 0;

    const tick = (now: number) => {
      const next = Math.min(1, (now - started) / ASSESS_MS);
      setProgress(next);
      if (next >= 1) {
        navigate('/assess/review', {
          state: { videoUrl: job.videoUrl, fileName: job.fileName },
        });
        return;
      }
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [job, navigate]);

  function startAssessment(file: File) {
    if (!isVideoFile(file)) {
      setError('That file isn’t a video. Choose an MP4, MOV, or WebM.');
      return;
    }

    setError(null);
    setProgress(0);
    setJob({
      videoUrl: stageVideo(file),
      fileName: file.name,
      fileSize: file.size,
    });
  }

  function cancelAssessment() {
    if (job) releaseVideo(job.videoUrl);
    setJob(null);
    setProgress(0);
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
      <AssessingScreen
        fileName={job.fileName}
        fileSize={job.fileSize}
        progress={progress}
        onCancel={cancelAssessment}
      />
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
        </div>

        <input
          ref={inputRef}
          type="file"
          accept="video/*,.mkv,.mov,.m4v"
          className="hidden"
          onChange={onInputChange}
        />

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          aria-describedby={error ? 'video-upload-error' : undefined}
          className={`flex min-h-72 w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-3xl border-2 border-dashed px-6 text-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide ${
            dragging ? 'border-tide bg-tide-soft' : 'border-panel-edge bg-panel hover:border-tide'
          }`}
        >
          <UploadMark />
          <span className="text-xl font-medium">
            {dragging ? 'Release to start the assessment' : 'Upload video'}
          </span>
          <span className="text-ink-soft">or click to browse</span>
        </button>

        {error ? (
          <p id="video-upload-error" role="alert" className="text-center text-sm font-medium text-ink">
            {error}
          </p>
        ) : null}
      </div>
    </main>
  );
}

function AssessingScreen({
  fileName,
  fileSize,
  progress,
  onCancel,
}: {
  fileName: string;
  fileSize: number;
  progress: number;
  onCancel: () => void;
}) {
  return (
    <main className="relative flex h-full items-center justify-center p-4">
      <BackButton onClick={onCancel} className="absolute top-4 left-4 md:top-6 md:left-6" />
      <div className="flex w-full max-w-md flex-col items-center gap-6 text-center">
        <ProgressRing progress={progress} />
        <h1 className="text-3xl font-semibold tracking-tight md:text-4xl">Assessing video</h1>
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

function ProgressRing({ progress }: { progress: number }) {
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - progress);
  const percent = Math.round(progress * 100);

  return (
    <div
      className="relative h-36 w-36"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-label="Assessment progress"
    >
      <svg viewBox="0 0 120 120" className="h-full w-full">
        <circle cx="60" cy="60" r={radius} className="fill-none stroke-panel-edge" strokeWidth="8" />
        <circle
          cx="60"
          cy="60"
          r={radius}
          className="fill-none stroke-tide"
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
      <path
        d="M24 30V16m0 0-5 5m5-5 5 5"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
